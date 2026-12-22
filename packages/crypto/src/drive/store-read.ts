/*
 * Reading a range of an object from the store, for the keyed worker. Nothing here holds or sees a
 * key: a URL and a range go in, ciphertext comes out. The worker reads outside its queue, so what a
 * read may do while other work goes on is all in this file.
 */

/* A read is given up after this long with no byte of it arriving; the caller may try again. */
export const READ_SILENCE_MS = 60_000;
/*
 * And however it goes, after a minute and the time its bytes take at this many a second: far below
 * any line that is of use (64 kbit/s, for each of several at once), so only a store that keeps a
 * read alive byte by byte meets it. A thumbnail has just over a minute, a chunk some eighteen.
 */
export const READ_FLOOR_BYTES_PER_SECOND = 8 * 1024;
export const readLimitMs = (bytes: number) =>
    READ_SILENCE_MS + (bytes / READ_FLOOR_BYTES_PER_SECOND) * 1000;
/*
 * From a read's first turn to its answer (a slot waited for, the store, its second turn), the worker
 * tells the page it is still alive this often: well under the 60 s after which the page locks.
 */
export const READ_HEARTBEAT_MS = 20_000;

export type StoreRead =
    | { ok: true; bytes: Uint8Array<ArrayBuffer> }
    | { ok: false; status: number; retryable: boolean; message: string };

const CANCELLED: StoreRead = { ok: false, status: 0, retryable: false, message: 'Cancelled.' };

/*
 * The range's bytes, or why there are none. It never rejects: an abort, a dropped connection and a
 * silent store are answers. `moved` hears how much has come.
 */
export async function readRange(
    url: string,
    range: { start: number; end: number },
    signal: AbortSignal,
    moved?: (loaded: number, total: number) => void,
): Promise<StoreRead> {
    if (signal.aborted) return CANCELLED;
    const expected = range.end - range.start + 1;
    const request = new AbortController();
    const stop = () => request.abort();
    signal.addEventListener('abort', stop);
    let quiet = setTimeout(stop, READ_SILENCE_MS);
    const limit = setTimeout(stop, readLimitMs(expected));
    const heard = () => {
        clearTimeout(quiet);
        quiet = setTimeout(stop, READ_SILENCE_MS);
    };
    try {
        const response = await fetch(url, {
            headers: { Range: `bytes=${range.start}-${range.end}` },
            signal: request.signal,
            cache: 'no-store',
        });
        const { status } = response;
        // A 200 is the whole object, which is the range only where the object has a single chunk.
        if (status !== 206 && status !== 200) {
            stop();
            return {
                ok: false,
                status,
                retryable: status === 408 || status === 429 || status >= 500,
                message: `The storage server answered ${status}.`,
            };
        }
        if (!response.body)
            return {
                ok: false,
                status,
                retryable: false,
                message: 'The storage server sent no data.',
            };
        const bytes = new Uint8Array(expected);
        let received = 0;
        const reader = response.body.getReader();
        for (;;) {
            heard();
            const { done, value } = await reader.read();
            if (done) break;
            if (received + value.byteLength > expected) {
                stop();
                return {
                    ok: false,
                    status,
                    retryable: false,
                    message: 'The storage server sent more data than the range asked for.',
                };
            }
            bytes.set(value, received);
            received += value.byteLength;
            moved?.(received, expected);
        }
        if (received !== expected)
            return {
                ok: false,
                status,
                retryable: true,
                message: 'The storage server sent less data than the range asked for.',
            };
        return { ok: true, bytes };
    } catch (error) {
        if (signal.aborted) return CANCELLED;
        return {
            ok: false,
            status: 0,
            retryable: true,
            message: request.signal.aborted
                ? 'The storage server timed out.'
                : `The connection dropped: ${error instanceof Error ? error.message : 'unknown error'}`,
        };
    } finally {
        clearTimeout(quiet);
        clearTimeout(limit);
        signal.removeEventListener('abort', stop);
    }
}

/* At most `limit` of what is run through it at once; the rest wait, first come first served. */
export function slots(limit: number) {
    let out = 0;
    const waiting: (() => void)[] = [];
    return async <T>(run: () => Promise<T>): Promise<T> => {
        // A slot handed on (below) is never counted free in between.
        if (out < limit) out++;
        else await new Promise<void>((resolve) => waiting.push(resolve));
        try {
            return await run();
        } finally {
            const next = waiting.shift();
            if (next) next();
            else out--;
        }
    };
}
