import { Gunzip, Inflate } from 'fflate';
import {
    listTar,
    RangeInput,
    TAR_LIMITS,
    type TarEntry,
    type TarInput,
    type TarListing,
} from './tar-format';
import { ZipArchive, type Source } from './zip-archive';
import { crc32, hiddenCount, listEntries, ZipError, type Folders, type Listed } from './zip-format';

/*
 * One open tar or tar.gz (docs/file-tools-design.md, section 1 (g)), behind the same face as a zip
 * (zip-archive.ts), so the archive's worker, the viewer and the extraction take either.
 *
 * - **A plain tar** is listed a header at a time by range, skipping the data; an entry's data is
 *   stored, so a preview or download reads it by range at any size.
 * - **A tar.gz** can't seek. Listing streams the whole file once through the browser's
 *   `DecompressionStream('gzip')`, to the end of the gzip stream, so every member's CRC-32 and size
 *   are checked before anything is shown; opening an entry streams again from the start to it.
 *   Chromium's stream stops at the end of the first member and fails on what follows ("Junk found
 *   after end of compressed data"), and pigz and others write several members: so if the
 *   browser's pass fails, or ends without the tar's end-of-archive block, the archive is listed
 *   again from the start with fflate's streaming Gunzip, which goes on through every member. Its
 *   inflater is patched (patches/fflate@0.8.3.patch) to refuse the deflate data zlib refuses, as
 *   the browsers' and the core's do. It checks neither a member's CRC nor its size, so those are
 *   checked here, and its leniency at the end (a few bytes after the last member are dropped
 *   quietly) by holding the last member to the file's last eight bytes. Whichever lists the archive
 *   reads its entries after.
 * - **Bombs.** A tar.gz has no declared sizes to hold it, so the stream keeps a running ratio:
 *   200:1 as a whole once 1 MiB has come out (`gzip-ratio`), 32 GiB at most while listing, and no
 *   more than 1 MiB of compressed input that brings out nothing.
 *
 * Extraction reads its files in the order of their data; a tar.gz's are read from one stream that
 * is kept between files (`#cursor`), so an archive is decompressed once to list it and once to
 * extract it, never once a file.
 */

/* A gzip stream the decoder refused: the browser's may be wrong about a second member, fflate's is final. */
class GzipDamage extends Error {}

/* What is read from the archive at a time, and fed to a decoder at a time (WebKit's hands back a write's whole output at once). */
const READ_BYTES = 256 * 1024;
const FEED_BYTES = 16 * 1024;
/* What a preview or download is read in from a plain tar. */
const PIECE_BYTES = 1024 * 1024;

/* What a tar.gz has decompressed so far, held to the ratio, the listing's cap and the quiet rule. */
export class GzipCounter {
    produced = 0;
    consumed = 0;
    #quietFrom = 0;
    constructor(readonly cap: number = Number.MAX_SAFE_INTEGER) {}

    fed(total: number) {
        this.consumed = total;
        if (this.consumed - this.#quietFrom > TAR_LIMITS.quietBytes) throw new ZipError('damaged');
    }

    wrote(bytes: number) {
        if (bytes === 0) return;
        this.produced += bytes;
        this.#quietFrom = this.consumed;
        if (this.produced > this.cap) throw new ZipError('directory-too-large');
        if (
            this.produced > TAR_LIMITS.ratioFrom &&
            this.produced > TAR_LIMITS.ratio * this.consumed
        )
            throw new ZipError('gzip-ratio');
    }
}

/* `source`'s reads, failures said as `unreadable` (the network, the store), never as damage. */
function readable(source: Source): Source {
    return {
        size: source.size,
        read: (offset, length) =>
            source.read(offset, length).then(
                (bytes) => {
                    if (bytes.length !== Math.min(length, source.size - offset))
                        throw new ZipError('damaged');
                    return bytes;
                },
                (error: unknown) => {
                    throw error instanceof ZipError ? error : new ZipError('unreadable');
                },
            ),
    };
}

/* `source` for one call: each read refused once `signal` is aborted. */
function stoppable(source: Source, signal?: AbortSignal): Source {
    if (!signal) return source;
    return {
        size: source.size,
        read: (offset, length) => {
            if (signal.aborted) return Promise.reject(new Error('Stopped.'));
            return source.read(offset, length);
        },
    };
}

export type GzipEngine = 'native' | 'fflate';

/*
 * The decompressed bytes of the whole gzip file through the browser's DecompressionStream, which
 * checks each member's CRC-32 and size itself. A decoder's refusal is GzipDamage.
 */
async function* nativeGunzip(source: Source, counter: GzipCounter): AsyncGenerator<Uint8Array> {
    const stream = new DecompressionStream('gzip');
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    // Ours, not the decoder's: a read that failed (unreadable) or a refusal of the counter's.
    let refusal: ZipError | null = null;
    const feeding = (async () => {
        for (let at = 0; at < source.size;) {
            const bytes = await source.read(at, Math.min(READ_BYTES, source.size - at));
            for (let fed = 0; fed < bytes.length; fed += FEED_BYTES) {
                const piece = bytes.subarray(fed, fed + FEED_BYTES);
                // Charged before the decoder has it: its output can reach the reader before write() settles.
                counter.fed(at + fed + piece.length);
                await writer.write(piece as Uint8Array<ArrayBuffer>);
            }
            at += bytes.length;
        }
        await writer.close();
    })();
    feeding.catch((error: unknown) => {
        if (error instanceof ZipError) refusal ??= error;
        void writer.abort(error).catch(() => {});
    });
    // Anything else that failed is the decoder's refusal of the stream.
    const failed = () => refusal ?? new GzipDamage();
    try {
        for (;;) {
            let next: Awaited<ReturnType<typeof reader.read>>;
            try {
                next = await reader.read();
            } catch {
                throw failed();
            }
            if (next.done) break;
            counter.wrote(next.value.length);
            yield next.value;
        }
        await feeding.catch(() => {
            throw failed();
        });
    } finally {
        void reader.cancel().catch(() => {});
        void writer.abort().catch(() => {});
    }
}

/* The last `keep` bytes fed, by their offset in the file: where a member's trailer is found. */
class Recent {
    #pieces: { at: number; bytes: Uint8Array }[] = [];
    constructor(private readonly keep: number) {}

    push(at: number, bytes: Uint8Array) {
        this.#pieces.push({ at, bytes });
        const end = at + bytes.length;
        while (
            this.#pieces.length > 1 &&
            this.#pieces[0]!.at + this.#pieces[0]!.bytes.length < end - this.keep
        )
            this.#pieces.shift();
    }

    /* `length` bytes from `at`, or null once they are no longer held. */
    slice(at: number, length: number) {
        const out = new Uint8Array(length);
        let got = 0;
        for (const piece of this.#pieces) {
            const from = Math.max(at, piece.at);
            const to = Math.min(at + length, piece.at + piece.bytes.length);
            if (to <= from) continue;
            out.set(piece.bytes.subarray(from - piece.at, to - piece.at), from - at);
            got += to - from;
        }
        return got === length ? out : null;
    }
}

const u32 = (bytes: Uint8Array, at: number) =>
    (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0;

/*
 * The same through fflate's Gunzip, which reads every member. Each member's CRC-32 and size (its
 * trailer, the eight bytes before the next member's header) are checked here, and the last
 * member's against the file's last eight bytes: anything after the last member, which fflate drops
 * when it is short, fails that check.
 */
async function* fflateGunzip(source: Source, counter: GzipCounter): AsyncGenerator<Uint8Array> {
    const out: Uint8Array[] = [];
    let crc = 0;
    let length = 0;
    const recent = new Recent(TAR_LIMITS.quietBytes + READ_BYTES);
    let failure: Error | null = null;
    // Where the last member began (its header), and what it brought out: its trailer's place is checked at the end.
    let lastStart = 0;
    const member = (trailerAt: number) => {
        const trailer = recent.slice(trailerAt, 8);
        if (!trailer || u32(trailer, 0) !== crc || u32(trailer, 4) !== length % 2 ** 32)
            throw new GzipDamage();
        crc = 0;
        length = 0;
    };
    const gunzip = new Gunzip((chunk) => {
        crc = crc32(chunk, crc);
        length += chunk.length;
        out.push(chunk);
    });
    gunzip.onmember = (offset) => {
        try {
            member(offset - 8);
            lastStart = offset;
        } catch (error) {
            failure ??= error as Error;
        }
    };
    if (source.size < 18) throw new GzipDamage();
    for (let at = 0; at < source.size;) {
        const bytes = await source.read(at, Math.min(READ_BYTES, source.size - at));
        for (let fed = 0; fed < bytes.length; fed += FEED_BYTES) {
            const piece = bytes.subarray(fed, fed + FEED_BYTES);
            recent.push(at + fed, piece);
            try {
                gunzip.push(piece, at + fed + piece.length >= source.size);
            } catch {
                throw new GzipDamage();
            }
            if (failure) throw failure;
            counter.fed(at + fed + piece.length);
            while (out.length) {
                const chunk = out.shift()!;
                counter.wrote(chunk.length);
                yield chunk;
            }
        }
        at += bytes.length;
    }
    const isize = length % 2 ** 32;
    member(source.size - 8);
    await lastMemberEndsAtTrailer(source, lastStart, isize);
}

/*
 * The last member's deflate stream ends exactly where the file's last eight bytes begin. fflate
 * drops up to three bytes after a member unread, so the trailer test alone can't tell a trailer
 * from padding that happens to match it (an empty member's trailer is all zeros). The member's
 * header is read again; its deflate data then goes through the browser's raw inflater where there
 * is one that refuses bytes after a stream, else is checked by framing with fflate alone (the fallback may run with no browser
 * decoder at all): its deflate data up to the trailer must decode to its end, to `isize` bytes, and
 * without the last byte before the trailer must NOT. A stream that ends exactly there needs that
 * byte (it holds the final block's last bits); one that ends sooner, with anything after it,
 * decodes whole without it. The main pass already held the stream to the bomb rules.
 */
async function lastMemberEndsAtTrailer(source: Source, start: number, isize: number) {
    const end = source.size - 8;
    // The header, read through a window of up to 64 KiB at a time: the optional names are scanned
    // for their NUL in the window, never a read a byte, within the quiet rule's bound.
    let at = start;
    let window: Uint8Array = new Uint8Array(0);
    let windowAt = start;
    const byte = async () => {
        if (at >= end || at - start > TAR_LIMITS.quietBytes) throw new GzipDamage();
        if (at >= windowAt + window.length) {
            windowAt = at;
            window = await source.read(at, Math.min(64 * 1024, end - at));
            if (!window.length) throw new GzipDamage();
        }
        return window[at++ - windowAt]!;
    };
    const head: number[] = [];
    for (let k = 0; k < 10; k++) head.push(await byte());
    if (head[0] !== 0x1f || head[1] !== 0x8b || head[2] !== 8) throw new GzipDamage();
    const flags = head[3]!;
    if (flags & 4) {
        const xlen = (await byte()) | ((await byte()) << 8);
        for (let k = 0; k < xlen; k++) await byte();
    }
    for (const flag of [8, 16]) if (flags & flag) while ((await byte()) !== 0);
    if (flags & 2) for (let k = 0; k < 2; k++) await byte();
    if (at >= end) throw new GzipDamage();
    // The browser's raw inflater where there is one that refuses anything after the stream.
    const native = await rawInflater();
    if (native) return nativeEndsAt(native, source, at, end, isize);
    // Else by framing with fflate.
    // The deflate data to the trailer, pushed as final: it must end, having brought out `isize`.
    let produced = 0;
    const whole = new Inflate((chunk) => (produced += chunk.length));
    try {
        for (let from = at; from < end;) {
            const bytes = await source.read(from, Math.min(FEED_BYTES, end - from));
            if (!bytes.length) throw new GzipDamage();
            from += bytes.length;
            whole.push(bytes, from >= end);
        }
    } catch (error) {
        throw error instanceof ZipError ? error : new GzipDamage();
    }
    if (produced % 2 ** 32 !== isize) throw new GzipDamage();
    // The same less its last byte, pushed as final: it must run out before its end.
    const short = end - 1;
    const inflate = new Inflate(() => {});
    let ended = false;
    try {
        if (at >= short) inflate.push(new Uint8Array(0), true);
        for (let from = at; from < short;) {
            const bytes = await source.read(from, Math.min(FEED_BYTES, short - from));
            if (!bytes.length) throw new GzipDamage();
            from += bytes.length;
            inflate.push(bytes, from >= short);
        }
        ended = true;
    } catch (error) {
        if (error instanceof ZipError || error instanceof GzipDamage) throw error;
        // fflate's "unexpected EOF" (code 0): the stream needed the byte left out, so it ends at
        // the trailer. Anything else is damage the main pass would have met.
        if ((error as { code?: unknown }).code !== 0) throw new GzipDamage();
    }
    if (ended) throw new GzipDamage();
}

/*
 * Whether this runtime's raw deflate decoder refuses bytes after the end of a stream, as browsers
 * and Node 24 do and Node 22 doesn't: an empty final block (03 00) and one byte more. Asked once
 * per DecompressionStream, since the end check depends on it.
 */
const strictness = new WeakMap<object, Promise<boolean>>();
function refusesTrailing(Decoder: typeof DecompressionStream) {
    let known = strictness.get(Decoder);
    if (!known) {
        known = (async () => {
            const stream = new Decoder('deflate-raw');
            const writer = stream.writable.getWriter();
            const reader = stream.readable.getReader();
            const draining = (async () => {
                while (!(await reader.read()).done);
            })();
            try {
                await writer.write(Uint8Array.of(3, 0, 0));
                await writer.close();
                await draining;
                return false;
            } catch {
                void draining.catch(() => {});
                return true;
            }
        })().catch(() => false);
        strictness.set(Decoder, known);
    }
    return known;
}

/*
 * The browser's raw deflate decoder, or null where it has none (or no DecompressionStream at all),
 * or where it takes bytes after a stream's end and so can't tell where the stream ends.
 */
async function rawInflater() {
    try {
        if (typeof DecompressionStream !== 'function') return null;
        if (!(await refusesTrailing(DecompressionStream))) return null;
        return new DecompressionStream('deflate-raw');
    } catch {
        return null;
    }
}

/* `[at, end)` through the browser's raw inflater: a whole stream, nothing after it, `isize` out. */
async function nativeEndsAt(
    stream: DecompressionStream,
    source: Source,
    at: number,
    end: number,
    isize: number,
) {
    const writer = stream.writable.getWriter();
    const reader = stream.readable.getReader();
    const feeding = (async () => {
        for (let from = at; from < end;) {
            const bytes = await source.read(from, Math.min(READ_BYTES, end - from));
            if (!bytes.length) throw new GzipDamage();
            await writer.write(bytes as Uint8Array<ArrayBuffer>);
            from += bytes.length;
        }
        await writer.close();
    })();
    feeding.catch(() => void writer.abort().catch(() => {}));
    let produced = 0;
    try {
        for (;;) {
            const next = await reader.read();
            if (next.done) break;
            produced += next.value.length;
        }
        await feeding;
    } catch (error) {
        throw error instanceof ZipError ? error : new GzipDamage();
    } finally {
        void reader.cancel().catch(() => {});
    }
    if (produced % 2 ** 32 !== isize) throw new GzipDamage();
}

/* A gzip stream read forward as a tar: what listTar reads, and what an entry is read from. */
class GzipInput implements TarInput {
    #position = 0;
    #chunk: Uint8Array = new Uint8Array(0);
    #at = 0;
    #done = false;
    #failed = false;
    constructor(private readonly chunks: AsyncGenerator<Uint8Array>) {}

    get position() {
        return this.#position;
    }

    /* Whether the stream itself refused (its decoder, a cap, the store): it can't be read on. */
    get failed() {
        return this.#failed;
    }

    async #fill() {
        while (this.#at >= this.#chunk.length) {
            if (this.#done) return false;
            let next: IteratorResult<Uint8Array>;
            try {
                next = await this.chunks.next();
            } catch (error) {
                this.#failed = true;
                throw error;
            }
            if (next.done) {
                this.#done = true;
                return false;
            }
            this.#chunk = next.value;
            this.#at = 0;
        }
        return true;
    }

    /* The next bytes, at most `length`, as they come: a view, never copied. */
    async next(length: number) {
        if (length <= 0 || !(await this.#fill())) return new Uint8Array(0);
        const take = Math.min(length, this.#chunk.length - this.#at);
        const out = this.#chunk.subarray(this.#at, this.#at + take);
        this.#at += take;
        this.#position += take;
        return out;
    }

    async read(length: number) {
        const out = new Uint8Array(length);
        let got = 0;
        while (got < length) {
            const piece = await this.next(length - got);
            if (!piece.length) break;
            out.set(piece, got);
            got += piece.length;
        }
        return got === length ? out : out.slice(0, got);
    }

    async skip(length: number) {
        let moved = 0;
        while (moved < length) {
            const piece = await this.next(length - moved);
            if (!piece.length) break;
            moved += piece.length;
        }
        return moved;
    }

    /* Reads to the end of the stream: every member's checks. */
    async drain() {
        while ((await this.next(Number.MAX_SAFE_INTEGER)).length);
    }

    close() {
        void this.chunks.return(undefined).catch(() => {});
    }
}

function gunzip(engine: GzipEngine, source: Source, counter: GzipCounter) {
    return engine === 'native' ? nativeGunzip(source, counter) : fflateGunzip(source, counter);
}

const hasNative = () => typeof DecompressionStream === 'function';

/* Lists a tar.gz: the browser's stream first, fflate's if that failed or stopped short. */
async function listGzip(source: Source, engines: GzipEngine[]) {
    for (const [i, engine] of engines.entries()) {
        const input = new GzipInput(gunzip(engine, source, new GzipCounter(TAR_LIMITS.gzipBytes)));
        try {
            let listing: TarListing;
            try {
                listing = await listTar(input);
            } catch (error) {
                // The tar inside refused: the stream is read to its end first, and a refusal of
                // the stream itself (a bomb, a broken member) comes first, as in the core, which
                // meets the two in another order.
                if (!input.failed) await input.drain();
                throw error;
            }
            await input.drain();
            // The browser's stream that ended without the tar's end block may have stopped after a member.
            if (engine === 'native' && !listing.marked && i + 1 < engines.length) continue;
            return { listing, engine };
        } catch (error) {
            if (i + 1 >= engines.length)
                throw error instanceof GzipDamage ? new ZipError('damaged') : error;
            // A refusal that isn't the decoder's (the network, a bomb, the store) is the same in any decoder.
            if (
                error instanceof ZipError &&
                ['unreadable', 'gzip-ratio', 'directory-too-large', 'too-many-entries'].includes(
                    error.code,
                )
            )
                throw error;
        } finally {
            input.close();
        }
    }
    throw new ZipError('damaged');
}

const GZIP_MAGIC = (head: Uint8Array) => head[0] === 0x1f && head[1] === 0x8b;

export class TarArchive {
    #source: Source;
    #closed = false;
    #folders: Folders | null;
    /* A tar.gz's stream kept between reads, where the last one stopped: only the archive's own source's. */
    #cursor: { input: GzipInput; busy: boolean } | null = null;

    private constructor(
        source: Source,
        readonly entries: TarEntry[],
        { listed, folders }: { listed: Listed[]; folders: Folders },
        /* null: a plain tar. */
        readonly engine: GzipEngine | null,
    ) {
        this.#source = source;
        this.listed = listed;
        this.#folders = folders;
    }

    readonly listed: Listed[];

    /*
     * Lists the archive, a plain tar or (by its first two bytes) a tar.gz. `engines`: the decoders a
     * tar.gz is tried with, in order (the tests hold each to the table on its own).
     */
    static async open(
        given: Source,
        engines: GzipEngine[] = hasNative() ? ['native', 'fflate'] : ['fflate'],
    ) {
        const source = readable(given);
        const head = source.size >= 2 ? await source.read(0, 2) : new Uint8Array(0);
        let listing: TarListing;
        let engine: GzipEngine | null = null;
        if (GZIP_MAGIC(head)) ({ listing, engine } = await listGzip(source, engines));
        else listing = await listTar(new RangeInput(source));
        const listed = listEntries(listing.entries);
        // An entry of a tar.gz is reached by decompressing the archive from its start: no range to read
        // it by, and the whole archive is what opening it reads.
        if (engine) {
            for (const entry of listing.entries) entry.packed = source.size;
            for (const item of listed.listed) {
                item.stored = false;
                item.packed = source.size;
            }
        }
        return new TarArchive(source, listing.entries, listed, engine);
    }

    takeFolders(): Folders {
        const folders = this.#folders ?? { parents: new Uint32Array(1), names: '' };
        this.#folders = null;
        return folders;
    }

    get hidden() {
        return hiddenCount(this.listed);
    }

    get unlocked() {
        return false;
    }

    close() {
        this.#closed = true;
        this.#cursor?.input.close();
        this.#cursor = null;
    }

    /* Nothing in a tar is locked. */
    async unlock(_password?: string, _index?: number, _signal?: AbortSignal) {
        return false;
    }

    #entry(index: number) {
        if (this.#closed) throw new ZipError('damaged');
        const entry = this.entries[index];
        if (!entry) throw new ZipError('damaged');
        if (entry.directory) throw new ZipError('directory');
        if (entry.link) throw new ZipError('link');
        if (entry.kind === 'unsupported') throw new ZipError('method');
        return entry;
    }

    #nested(index: number) {
        return this.listed.some((item) => item.index === index && item.nested);
    }

    /*
     * The entry's bytes through `write`, in pieces: by range from a plain tar; from a tar.gz, its
     * stream from the start (or from where the archive's kept stream stopped, when that is before
     * it) to the entry, then its bytes.
     */
    async #read(
        entry: TarEntry,
        write: (chunk: Uint8Array) => void | Promise<void>,
        signal?: AbortSignal,
        own?: Source,
    ) {
        const source = stoppable(own ? readable(own) : this.#source, signal);
        if (source.size !== this.#source.size) throw new ZipError('damaged');
        const closed = () => this.#closed || signal?.aborted === true;
        if (!this.engine) {
            for (let at = 0; at < entry.size;) {
                if (closed()) throw new ZipError('damaged');
                const piece = await source.read(
                    entry.offset + at,
                    Math.min(PIECE_BYTES, entry.size - at),
                );
                if (!piece.length) throw new ZipError('short');
                at += piece.length;
                await write(piece);
            }
            return;
        }
        // The kept stream, when it is free and not past the entry; else a new one from the start. The
        // kept one reads the archive's own source, never this call's signal: a later call may take it
        // on. This call's stop is checked between its pieces instead.
        let cursor: { input: GzipInput; busy: boolean };
        const kept = this.#cursor;
        if (!own && kept && !kept.busy && kept.input.position <= entry.offset) cursor = kept;
        else {
            const from = own ? source : this.#source;
            cursor = {
                input: new GzipInput(gunzip(this.engine, from, new GzipCounter())),
                busy: false,
            };
            if (!own && !kept?.busy) {
                kept?.input.close();
                this.#cursor = cursor;
            }
        }
        const keep = cursor === this.#cursor;
        cursor.busy = true;
        let ok = false;
        try {
            const input = cursor.input;
            while (input.position < entry.offset) {
                if (closed()) throw new ZipError('damaged');
                const passed = await input.next(
                    Math.min(entry.offset - input.position, PIECE_BYTES),
                );
                if (!passed.length) throw new ZipError('short');
            }
            let left = entry.size;
            while (left > 0) {
                if (closed()) throw new ZipError('damaged');
                const piece = await input.next(Math.min(left, PIECE_BYTES));
                if (!piece.length) throw new ZipError('short');
                left -= piece.length;
                // A copy: the view is the decoder's, and a write may keep what it is given.
                await write(piece.slice());
            }
            ok = true;
        } finally {
            cursor.busy = false;
            // A stream stopped part-way, or one of a download's own, isn't kept.
            if (!ok || !keep) {
                cursor.input.close();
                if (this.#cursor === cursor) this.#cursor = null;
            }
        }
    }

    /* For the viewer: the entry read whole, at most `limit` bytes. */
    async preview(index: number, limit: number, signal?: AbortSignal) {
        const entry = this.#entry(index);
        if (this.#nested(index)) throw new ZipError('nested');
        if (entry.size > limit) throw new ZipError('too-large');
        const out = new Uint8Array(entry.size);
        let at = 0;
        await this.#read(
            entry,
            (chunk) => {
                if (at + chunk.length > out.length) throw new ZipError('size');
                out.set(chunk, at);
                at += chunk.length;
            },
            signal,
        );
        if (at !== entry.size) throw new ZipError('short');
        return out;
    }

    /* The rules a preview meets, without its size limit, the bytes thrown away (the tests' table). */
    async check(index: number) {
        const entry = this.#entry(index);
        if (this.#nested(index)) throw new ZipError('nested');
        let at = 0;
        await this.#read(entry, (chunk) => {
            at += chunk.length;
        });
        if (at !== entry.size) throw new ZipError('short');
    }

    /* Where a plain tar's entry's bytes are in the archive: a tar.gz has no such place. */
    async span(index: number) {
        const entry = this.#entry(index);
        if (this.#nested(index) || this.engine) throw new ZipError('damaged');
        return { offset: entry.offset, size: entry.size };
    }

    /* For a download or an extraction: every piece as it comes. `source`: the download's own reader. */
    async download(
        index: number,
        write: (chunk: Uint8Array) => void | Promise<void>,
        signal?: AbortSignal,
        _password?: string | null,
        source?: Source,
    ) {
        const entry = this.#entry(index);
        let at = 0;
        await this.#read(
            entry,
            async (chunk) => {
                at += chunk.length;
                if (at > entry.size) throw new ZipError('size');
                await write(chunk);
            },
            signal,
            source,
        );
        if (at !== entry.size) throw new ZipError('short');
    }
}

/* An archive open in a worker: a zip or a tar, behind one face. */
export type Archive = ZipArchive | TarArchive;
export type ArchiveFormat = 'zip' | 'tar';

/* Opens `source` as the archive its name says (the page decides: lib/archives/format.ts). */
export function openArchiveSource(format: ArchiveFormat, source: Source): Promise<Archive> {
    return format === 'tar' ? TarArchive.open(source) : ZipArchive.open(source);
}
