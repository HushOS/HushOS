import type VipsFactory from 'wasm-vips';
import { RESULT_MAX_BYTES } from '@/lib/tools/protocol';
import { declaredProfile } from './icc';

/*
 * The image module (docs/file-tools-design.md, section 2, "The image module: one engine, two
 * entry points"): libvips, compiled to WebAssembly single-threaded (vendor/wasm-vips), decodes an
 * image upright with its colour profile kept, applies operations (resize, crop, rotate, flip,
 * composite), and encodes JPEG, PNG or WebP, keeping or stripping metadata as asked. Conversion
 * (feature (e)) calls it directly; editing's image editor (milestone 3) records operations and
 * calls `apply` on save, so there is one pipeline.
 *
 * It holds no keys and reads nothing itself: it is given bytes (or, for a kind the browser decodes,
 * pixels) and hands back bytes. Every libvips object it makes is deleted before it returns, so a
 * run of 200 images holds one at a time. Runs in the image worker (images.tool-worker.ts) and, in
 * the tests, in Node over the same WebAssembly.
 */

export type Vips = Awaited<ReturnType<typeof VipsFactory>>;
type Image = InstanceType<Vips['Image']>;

export type ImageFormat = 'jpeg' | 'png' | 'webp';

/* A kind libvips reads here; HEIC, AVIF and BMP are decoded by the browser and come in as pixels. */
export type SourceKind = 'jpeg' | 'png' | 'webp' | 'gif' | 'heif' | 'bmp' | 'other';

/* Why an image was refused, as a code the page puts into words. */
export class ImageRefused extends Error {
    constructor(readonly reason: 'damaged' | 'too-many-pixels' | 'too-large' | 'too-much-memory') {
        super(reason);
    }
}

/*
 * The WebAssembly heap is capped at a tools run's 512 MiB (vendor/wasm-vips: -sMAXIMUM_MEMORY;
 * docs/file-tools-design.md, section 3, Memory), so a conversion past it fails rather than taking
 * the tab with it. Each image is planned before a pixel is decoded, and refused in words when it
 * would not fit in what the runtime and libvips leave of it (they start in 64 MiB).
 */
export const HEAP_CAP_BYTES = 512 * 1024 * 1024;
export const PLAN_BYTES = 448 * 1024 * 1024;
const MiB = 1024 * 1024;

export type Plan = {
    /* What of the input sits in the heap whole: the browser's pixels, or a WebP or GIF file. */
    inputBytes: number;
    /* The decoded source held whole, for a turn or an edit; nothing when it is read in order. */
    heldBytes: number;
    outPixels: number;
    /* With alpha or without. */
    outBands: number;
    format: ImageFormat;
    lossless: boolean;
};

/*
 * A conversion's peak use of the heap, from what was measured at 12 to 48 megapixels (each figure
 * at or above it; docs/file-tools-design.md, "As built: (e)"): JPEG and PNG are decoded and written
 * a strip at a time, straight out to JavaScript, so they take little beyond the pipeline's 64 MiB.
 * libwebp holds the whole picture: about 12.5 bytes a pixel lossy (15.5 with alpha); lossless took
 * 300 MiB from a megapixel and a half whatever the size, then about 120 bytes a pixel (80 MiB more
 * with alpha).
 */
export function planBytes(plan: Plan) {
    const alpha = plan.outBands === 4;
    const encoder =
        plan.format !== 'webp'
            ? 0
            : plan.lossless
              ? Math.max(300 * MiB, plan.outPixels * 120) + (alpha ? 80 * MiB : 0)
              : plan.outPixels * (alpha ? 15.5 : 12.5);
    return 64 * MiB + plan.inputBytes + plan.heldBytes + encoder;
}

/* The module's heap, kept when it starts, so the browser's pixels are copied in once. */
const heaps = new WeakMap<object, WebAssembly.Memory>();

/* What the module's memory has grown to, which it never gives back: the tests hold conversions to the cap by it. */
export function heapBytes(vips: Vips) {
    return heaps.get(vips)?.buffer.byteLength ?? 0;
}

/*
 * Starts libvips from its compiled WebAssembly (the worker's, compiled on the page; the tests' read
 * from the package), keeping hold of its memory.
 */
export async function startVips(
    factory: typeof VipsFactory,
    module: WebAssembly.Module,
    quiet = true,
): Promise<Vips> {
    let memory: WebAssembly.Memory | undefined;
    const vips = await factory({
        // Compiled already: nothing is fetched here (the worker's policy allows nothing).
        instantiateWasm(
            imports: WebAssembly.Imports,
            done: (instance: WebAssembly.Instance) => void,
        ) {
            void WebAssembly.instantiate(module, imports).then((instance) => {
                memory = Object.values(instance.exports).find(
                    (value): value is WebAssembly.Memory => value instanceof WebAssembly.Memory,
                );
                done(instance);
            });
            return {};
        },
        preRun: [vipsEnvironment],
        ...(quiet ? { print: () => {}, printErr: () => {} } : {}),
    } as unknown as Parameters<typeof VipsFactory>[0]);
    if (!memory) throw new Error('libvips started without its memory.');
    heaps.set(vips, memory);
    configureVips(vips);
    return vips;
}

export function sniffImage(bytes: Uint8Array): SourceKind {
    const at = (offset: number, text: string) => {
        for (let i = 0; i < text.length; i++)
            if (bytes[offset + i] !== text.charCodeAt(i)) return false;
        return true;
    };
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
    if (bytes[0] === 0x89 && at(1, 'PNG\r\n\x1a\n')) return 'png';
    if (at(0, 'RIFF') && at(8, 'WEBP')) return 'webp';
    if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'gif';
    if (at(4, 'ftyp')) return 'heif';
    if (at(0, 'BM')) return 'bmp';
    return 'other';
}

/* Kinds libvips decodes in this build; the rest go to the browser first. */
export const VIPS_KINDS: ReadonlySet<SourceKind> = new Set(['jpeg', 'png', 'webp', 'gif']);

/* Decoded pixels from the browser, unpremultiplied, upright, with what the file carried besides. */
export type Pixels = {
    data: Uint8Array;
    width: number;
    height: number;
    /* 3 (opaque) or 4 (with alpha). */
    bands: 3 | 4;
    icc: Uint8Array | null;
    exif: Uint8Array | null;
};

export type Operation =
    /* To exactly this size (the caller keeps the aspect: convertSize). */
    | { op: 'resize'; width: number; height: number }
    | { op: 'crop'; left: number; top: number; width: number; height: number }
    /* Clockwise quarter turns. */
    | { op: 'rotate'; turns: 1 | 2 | 3 }
    | { op: 'flip'; direction: 'horizontal' | 'vertical' }
    /*
     * RGBA pixels (unpremultiplied) drawn over the image at left, top: annotations. `colour`
     * (0xRRGGBB, sRGB): the one colour they are, drawn as the image's own profile writes it.
     */
    | { op: 'composite'; overlay: Pixels; left: number; top: number; colour?: number }
    /*
     * A solid box of one colour (0xRRGGBB, sRGB) put in place of the pixels under it (a redaction):
     * every band replaced, alpha opaque, so nothing of what was there survives in the result.
     */
    | {
          op: 'fill';
          left: number;
          top: number;
          width: number;
          height: number;
          colour: number;
      };

export type EncodeOptions = {
    format: ImageFormat;
    /* The most the result may be (a tool run's RESULT_MAX_BYTES by default): refused as too large past it. */
    maxBytes?: number;
    /* Keep the EXIF, XMP and IPTC (orientation reset to upright), or only the colour profile. */
    metadata: 'keep' | 'profile-only';
};

/*
 * Before libvips starts (the module's preRun): decoded images stay in the WebAssembly heap however
 * large, never spilled to a temporary file (the build's in-memory file system, but still a second
 * copy, and slower). The worker's own build is not the web one, which sets this itself.
 */
export function vipsEnvironment(module: { ENV: Record<string, string> }) {
    module.ENV.VIPS_DISC_THRESHOLD = '2g';
}

/* After it starts: one thread (there is no other), nothing cached, nothing libvips marks untrusted. */
export function configureVips(vips: Vips) {
    vips.concurrency(1);
    vips.Cache.max(0);
    vips.blockUntrusted(true);
}

/* JPEG at quality 92, as editing saves (editing-design.md, "The engine"); WebP the same where it is lossy. */
export const QUALITY = 92;

type Source = InstanceType<Vips['SourceCustom']>;

/* What one open image made, freed together at close: libvips images, the sources they read, and the pixels copied in. */
type Scope = { vips: Vips; made: (Image | Source)[]; pixels?: number };

type Allocator = { ___libc_malloc(size: number): number; ___libc_free(pointer: number): void };

/*
 * The bytes as a source libvips reads a piece at a time (and seeks in), rather than copies in the
 * heap: a 30 MB photo costs the heap nothing until it is decoded, and a JPEG or PNG read in order
 * never more than a strip of it. WebP and GIF are decoded from the whole file, which libvips then
 * reads into the heap once.
 */
function sourceOf(vips: Vips, scope: Scope, bytes: Uint8Array) {
    const source = track(scope, new vips.SourceCustom());
    let at = 0;
    source.onRead = (length: number) => {
        const chunk = bytes.subarray(at, at + length);
        at += chunk.byteLength;
        // The end is said with nothing at all: an empty array is read as more to come.
        return chunk.byteLength ? chunk : undefined;
    };
    source.onSeek = (offset: number, whence: number) => {
        const to = whence === 0 ? offset : whence === 1 ? at + offset : bytes.byteLength + offset;
        if (to < 0 || to > bytes.byteLength) return -1;
        at = to;
        return at;
    };
    return source;
}

function track<T extends Image | Source>(scope: Scope, image: T): T {
    scope.made.push(image);
    return image;
}

function release(scope: Scope) {
    for (const image of scope.made.splice(0).reverse())
        try {
            if (!image.isDeleted()) image.delete();
        } catch {
            // Already scheduled for deletion by embind: nothing left to free here.
        }
    if (scope.pixels) {
        // Last: nothing reads them once the images are gone.
        (scope.vips as unknown as Allocator).___libc_free(scope.pixels);
        scope.pixels = undefined;
    }
}

type Growable = ArrayBuffer & {
    resize(length: number): void;
    transferToFixedLength(): ArrayBuffer;
};
const GROWABLE =
    typeof (ArrayBuffer.prototype as Partial<Growable>).resize === 'function' &&
    typeof (ArrayBuffer.prototype as Partial<Growable>).transferToFixedLength === 'function';

/*
 * Encoded straight out to JavaScript as libvips writes it, never gathered in the heap, and never
 * past `maxBytes`: a write that would cross it stops the encoder, refused as too large, so a PNG
 * that would be 400 MB is never held. Gathered in one buffer reserved up to the limit and grown in
 * place (no second copy of the result), where the browser has those; in pieces otherwise.
 */
function writeOut(vips: Vips, image: Image, suffix: string, options: object, maxBytes: number) {
    let over = false;
    const growable = GROWABLE
        ? (new (ArrayBuffer as unknown as new (
              length: number,
              options: { maxByteLength: number },
          ) => Growable)(0, { maxByteLength: maxBytes }) as Growable)
        : null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    const target = new vips.TargetCustom();
    try {
        target.onWrite = (data: Uint8Array) => {
            if (data.byteLength > maxBytes - size) {
                over = true;
                return -1;
            }
            if (growable) {
                growable.resize(size + data.byteLength);
                new Uint8Array(growable, size).set(data);
            } else chunks.push(data.slice());
            size += data.byteLength;
            return data.byteLength;
        };
        try {
            image.writeToTarget(target, suffix, options);
        } catch (error) {
            if (over) throw new ImageRefused('too-large');
            throw error;
        }
    } finally {
        target.delete();
    }
    if (growable) return new Uint8Array(growable.transferToFixedLength());
    const out = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks.splice(0)) {
        out.set(chunk, at);
        at += chunk.byteLength;
    }
    return out;
}

/*
 * One image open in the module: upright once `apply`'d, with what encoding needs to know of the
 * source. `close()` frees everything made for it.
 */
export type Opened = {
    readonly width: number;
    readonly height: number;
    readonly kind: SourceKind;
    /* Upright size (an EXIF orientation of 5 to 8 swaps the sides). */
    readonly upright: { width: number; height: number };
    /* The EXIF orientation it was stored with (1 for pixels the browser drew upright). */
    readonly orientation: number;
    /* Whether its EXIF points at a GPS directory: a place it was taken. */
    readonly location: boolean;
    readonly alpha: boolean;
    apply(operations: readonly Operation[]): void;
    encode(options: EncodeOptions, onProgress?: (fraction: number) => void): Uint8Array;
    /* A small sRGB WebP of the result for Drive's thumbnail; null when none fits `maxBytes`. */
    thumbnail(edge: number, maxBytes: number): Uint8Array | null;
    /*
     * The image as it is (before any `apply`), upright, in sRGB, no larger than `edge` on its
     * longest side, for the editor's screen: PNG when it has transparency, JPEG otherwise. No
     * metadata.
     */
    preview(edge: number): { bytes: Uint8Array; format: 'jpeg' | 'png' };
    close(): void;
};

/*
 * Opens an image libvips decodes (JPEG, PNG, WebP, GIF's first frame) from its bytes. Only the
 * header is read here: an image past `maxPixels` is refused before a pixel is decoded.
 */
export function openBytes(vips: Vips, bytes: Uint8Array, maxPixels: number): Opened {
    const kind = sniffImage(bytes);
    if (!VIPS_KINDS.has(kind)) throw new ImageRefused('damaged');
    /*
     * WebP and GIF are read whole into a buffer that doubles as it grows (an allocation that ends
     * the module, not an error, if it fails), then decoded whole: never near the cap at 64 MB.
     */
    const mapped = kind === 'webp' || kind === 'gif' ? bytes.byteLength : 0;
    if (64 * MiB + 3 * mapped > PLAN_BYTES) throw new ImageRefused('too-much-memory');
    const scope: Scope = { vips, made: [] };
    try {
        const header = track(scope, openHeader(vips, sourceOf(vips, scope, bytes)));
        checkPixels(header.width, header.height, maxPixels);
        const orientation = header.getTypeof('orientation') ? header.getInt('orientation') : 1;
        const swapped = orientation >= 5 && orientation <= 8;
        // Read now: the blob is a view of the heap, gone once the header is let go.
        const location = header.getTypeof('exif-data')
            ? exifHasGps(header.getBlob('exif-data'))
            : false;
        const size = {
            width: header.width,
            height: header.height,
            bands: header.bands,
            sampleBytes: header.format === 'ushort' ? 2 : 1,
        };
        // Read: what libvips made for the header (a WebP's whole canvas, already) goes now.
        release(scope);
        return opened(vips, scope, null, size, {
            kind,
            file: bytes,
            mapped,
            orientation,
            location,
            upright: swapped
                ? { width: size.height, height: size.width }
                : { width: size.width, height: size.height },
            /*
             * 4:2:0 only from a 4:2:0 source (a JPEG's own; a WebP's is always 4:2:0). libvips
             * writes 4:2:0 or 4:4:4 and nothing between, so a 4:2:2 or 4:4:0 JPEG keeps all its
             * chroma rather than losing a direction of it.
             */
            subsampleJpeg: kind === 'jpeg' ? jpegIs420(bytes) : kind === 'webp',
            // A lossless WebP stays lossless, as a PNG does: an edit never makes it lossy.
            lossless:
                kind === 'png' || kind === 'gif' || (kind === 'webp' && webpIsLossless(bytes)),
        });
    } catch (error) {
        release(scope);
        throw error;
    }
}

/* Opens pixels the browser decoded (HEIC, AVIF, BMP), with the profile and Exif read from the file. */
export function openPixels(
    vips: Vips,
    pixels: Pixels,
    from: SourceKind,
    maxPixels: number,
): Opened {
    checkPixels(pixels.width, pixels.height, maxPixels);
    const scope: Scope = { vips, made: [] };
    try {
        // Copied into the heap once, and wrapped where they lie (libvips's own copy would be a second).
        const heap = heaps.get(vips);
        if (!heap) throw new Error('libvips was started without startVips.');
        const length = pixels.data.byteLength;
        if (length !== pixels.width * pixels.height * pixels.bands)
            throw new ImageRefused('damaged');
        if (64 * MiB + length > PLAN_BYTES) throw new ImageRefused('too-much-memory');
        const pointer = (vips as unknown as Allocator).___libc_malloc(length);
        if (!pointer) throw new ImageRefused('too-much-memory');
        scope.pixels = pointer;
        new Uint8Array(heap.buffer, pointer, length).set(pixels.data);
        const raw = track(
            scope,
            vips.Image.newFromMemory(
                pointer,
                length,
                pixels.width,
                pixels.height,
                pixels.bands,
                vips.BandFormat.uchar,
            ),
        );
        const image = track(scope, raw.copy({ interpretation: 'srgb' }));
        if (pixels.icc) image.setBlob('icc-profile-data', pixels.icc);
        if (pixels.exif) image.setBlob('exif-data', pixels.exif);
        const size = {
            width: pixels.width,
            height: pixels.height,
            bands: pixels.bands,
            sampleBytes: 1,
        };
        return opened(vips, scope, image, size, {
            kind: from,
            file: null,
            mapped: pixels.data.byteLength,
            orientation: 1,
            location: pixels.exif ? exifHasGps(pixels.exif) : false,
            upright: { width: pixels.width, height: pixels.height },
            subsampleJpeg: from === 'heif',
            lossless: from === 'bmp',
        });
    } catch (error) {
        release(scope);
        throw error;
    }
}

/*
 * Whether a JPEG's frame is 4:2:0: luma sampled 2 x 2, both chroma 1 x 1. libvips names anything
 * subsampled "4:2:0", so the frame header is read here.
 */
export function jpegIs420(bytes: Uint8Array) {
    let at = 2;
    while (at + 4 <= bytes.length && bytes[at] === 0xff) {
        const marker = bytes[at + 1]!;
        const length = (bytes[at + 2]! << 8) | bytes[at + 3]!;
        if (marker === 0xda || marker === 0xd9 || length < 2) return false;
        const frame =
            marker >= 0xc0 &&
            marker <= 0xcf &&
            marker !== 0xc4 &&
            marker !== 0xc8 &&
            marker !== 0xcc;
        if (frame) {
            const body = bytes.subarray(at + 4, at + 2 + length);
            if (body[5] !== 3 || body.length < 15) return false;
            return body[7] === 0x22 && body[10] === 0x11 && body[13] === 0x11;
        }
        at += 2 + length;
    }
    return false;
}

function openHeader(vips: Vips, source: Source) {
    // Lazy: the header now, the pixels only when something asks for them.
    return guard(() => vips.Image.newFromSource(source, '', { fail_on: 'truncated' }));
}

function checkPixels(width: number, height: number, maxPixels: number) {
    if (!(width > 0 && height > 0)) throw new ImageRefused('damaged');
    if (width * height > maxPixels) throw new ImageRefused('too-many-pixels');
}

type Size = { width: number; height: number; bands: number; sampleBytes: number };

function opened(
    vips: Vips,
    scope: Scope,
    // The browser's pixels, held; none for a file, which is read again for each use.
    pixels: Image | null,
    size: Size,
    info: {
        kind: SourceKind;
        /* The file libvips reads, or none for pixels the browser drew. */
        file: Uint8Array | null;
        /* What of the input sits in the heap whole: the browser's pixels, or a file decoded from memory. */
        mapped: number;
        orientation: number;
        location: boolean;
        upright: { width: number; height: number };
        subsampleJpeg: boolean;
        lossless: boolean;
    },
): Opened {
    let current: Image | null = null;
    // Nothing done to it yet: a resize decodes from the file (shrinking as JPEG decodes), in order.
    let pristine = true;
    /*
     * Read from the file in order, a strip at a time, and never held whole: an upright file only
     * converted or resized. A turn needs the whole image (libvips decodes it into memory first);
     * pixels the browser drew are whole already.
     */
    let sequential = false;
    const sourceBytes = size.width * size.height * size.bands * size.sampleBytes;
    // What is decoded into memory whole besides: the file's pixels, for a turn or an edit.
    let heldBytes = 0;
    // What encode made: its size and whether it was put on white. The thumbnail shows no more than that.
    let made: { width: number; height: number; flattened: boolean } | null = null;
    /*
     * Shrinking pixels held whole with transparency (premultiplied, in floating point) took about
     * 4 bytes a source pixel more than the same image read in order.
     */
    const shrinkBytes = () =>
        size.bands === 4 && (pixels || heldBytes) ? 4 * size.width * size.height : 0;
    function fromFile(file: Uint8Array, access: 'sequential' | 'random') {
        return vips.Image.newFromSource(sourceOf(vips, scope, file), '', {
            access,
            fail_on: 'truncated',
        });
    }
    function base(random: boolean) {
        if (current) return current;
        const file = info.file;
        if (!file) current = pixels!;
        else if (info.orientation === 1 && !random) {
            sequential = true;
            current = track(
                scope,
                guard(() => fromFile(file, 'sequential')),
            );
        } else {
            heldBytes = sourceBytes;
            const whole = track(
                scope,
                guard(() => fromFile(file, 'random')),
            );
            current = track(
                scope,
                guard(() => whole.autorot()),
            );
        }
        return current;
    }
    return {
        width: size.width,
        height: size.height,
        kind: info.kind,
        upright: info.upright,
        orientation: info.orientation,
        location: info.location,
        alpha: size.bands === 2 || size.bands === 4,
        apply(operations) {
            for (const operation of operations) {
                /*
                 * A resize of the file as it is, alone, reads it again, in order; anything else
                 * needs it whole. Never as the first of several: what follows would be drawn on an
                 * image the thumbnail then reads again from the file, without it.
                 */
                const file = info.file;
                if (pristine && operation.op === 'resize' && file && operations.length === 1) {
                    const { width, height } = operation;
                    pristine = false;
                    if (width === info.upright.width && height === info.upright.height) continue;
                    current = track(
                        scope,
                        guard(() =>
                            vips.Image.thumbnailSource(sourceOf(vips, scope, file), width, {
                                height,
                                size: 'force',
                                fail_on: 'truncated',
                            }),
                        ),
                    );
                    // Turned after it is shrunk, so held whole at the new size.
                    sequential = info.orientation === 1;
                    if (!sequential) heldBytes = width * height * size.bands * size.sampleBytes;
                    continue;
                }
                const image: Image = base(true);
                // An overlay is copied into the heap and held there until the image is written.
                if (operation.op === 'composite') heldBytes += operation.overlay.data.byteLength;
                current = track(
                    scope,
                    guard(() => operate(vips, scope, image, operation)),
                );
                pristine = false;
            }
        },
        encode(options, onProgress) {
            let image: Image = base(false);
            const flatten = options.format === 'jpeg' && image.hasAlpha();
            // Before a pixel is decoded: what this would take of the heap, held to the plan's share of it.
            const plan =
                planBytes({
                    inputBytes: info.mapped,
                    heldBytes,
                    outPixels: image.width * image.height,
                    outBands: flatten ? image.bands - 1 : image.bands,
                    format: options.format,
                    lossless: info.lossless,
                }) + Math.max(shrinkBytes(), decodeBytes(info.kind, size));
            if (plan > PLAN_BYTES) throw new ImageRefused('too-much-memory');
            made = { width: image.width, height: image.height, flattened: flatten };
            if (flatten) {
                // White at full scale: 65,535 for 16-bit samples, where 255 is nearly black.
                const white = image.format === 'ushort' ? 65_535 : 255;
                image = track(
                    scope,
                    guard(() => image.flatten({ background: [white, white, white] })),
                );
            }
            if (options.metadata === 'keep') {
                // The pixels are upright now: the tag says so, whatever the source's said.
                image = track(
                    scope,
                    guard(() => image.copy()),
                );
                image.setInt('orientation', 1);
            }
            // The profile alone, never what a file holds after it, nor bytes that aren't one.
            if (image.getTypeof('icc-profile-data')) {
                const stored = image.getBlob('icc-profile-data');
                const profile = declaredProfile(stored)?.slice() ?? null;
                const drop = !profile && options.metadata === 'profile-only';
                if (drop || (profile && profile.length < stored.length)) {
                    image = track(
                        scope,
                        guard(() => image.copy()),
                    );
                    if (profile) image.setBlob('icc-profile-data', profile);
                    else image.remove('icc-profile-data');
                }
            }
            let last = 0;
            if (onProgress)
                image.onProgress = (percent: number) => {
                    if (percent - last < 5 && percent < 100) return;
                    last = percent;
                    onProgress(percent / 100);
                };
            const keep = options.metadata === 'keep' ? 'all' : 'icc';
            const maxBytes = options.maxBytes ?? RESULT_MAX_BYTES;
            const encoded = guard(() => {
                if (options.format === 'jpeg')
                    return writeOut(
                        vips,
                        image,
                        '.jpg',
                        { Q: QUALITY, subsample_mode: info.subsampleJpeg ? 'on' : 'off', keep },
                        maxBytes,
                    );
                if (options.format === 'png')
                    return writeOut(vips, image, '.png', { keep }, maxBytes);
                // Effort 2 of 6: the same size as libwebp's default (4) for photos, two to five times faster single-threaded.
                return writeOut(
                    vips,
                    image,
                    '.webp',
                    info.lossless
                        ? { lossless: true, effort: 2, keep }
                        : { Q: QUALITY, effort: 2, keep },
                    maxBytes,
                );
            });
            if (sequential) {
                // Read once and spent: freed before the thumbnail reads the file again.
                release(scope);
                current = null;
            }
            return encoded;
        },
        thumbnail(edge, maxBytes) {
            try {
                /*
                 * The result as encode made it, small: never larger than the result (a picture
                 * made smaller shows no more detail in its thumbnail than in itself), and on white
                 * when it was. From the file again, shrinking as it decodes, when the result was
                 * read in order (once only); from what is held otherwise.
                 */
                const longest = made
                    ? Math.max(made.width, made.height)
                    : Math.max(info.upright.width, info.upright.height);
                const side = Math.max(1, Math.min(edge, longest));
                const options = { height: side, size: 'down', output_profile: 'srgb' } as const;
                const file = info.file;
                let small = track(
                    scope,
                    guard(() =>
                        sequential && file
                            ? vips.Image.thumbnailSource(sourceOf(vips, scope, file), side, {
                                  ...options,
                                  fail_on: 'truncated',
                              })
                            : base(true).thumbnailImage(side, options),
                    ),
                );
                if (made?.flattened && small.hasAlpha()) {
                    const shown: Image = small;
                    const white = shown.format === 'ushort' ? 65_535 : 255;
                    small = track(
                        scope,
                        guard(() => shown.flatten({ background: [white, white, white] })),
                    );
                }
                for (const Q of [80, 60, 40]) {
                    const bytes = guard(() => small.writeToBuffer('.webp', { Q, keep: 'none' }));
                    if (bytes.byteLength <= maxBytes) return bytes;
                }
                return null;
            } catch (error) {
                // None fits, or it couldn't be made: the image goes without. A module that stopped does not.
                if (error instanceof ImageRefused) return null;
                throw error;
            }
        },
        preview(edge) {
            /*
             * Held to the plan before a pixel is decoded, as encode is: libvips decodes a WebP (or a
             * GIF) whole, at full size, even for a small copy.
             */
            if (!current && 64 * MiB + info.mapped + decodeBytes(info.kind, size) > PLAN_BYTES)
                throw new ImageRefused('too-much-memory');
            const longest = Math.max(info.upright.width, info.upright.height);
            const side = Math.max(1, Math.min(edge, longest));
            const options = { height: side, size: 'down', output_profile: 'srgb' } as const;
            const file = info.file;
            const small = track(
                scope,
                guard(() =>
                    file && !current
                        ? vips.Image.thumbnailSource(sourceOf(vips, scope, file), side, {
                              ...options,
                              fail_on: 'truncated',
                          })
                        : base(true).thumbnailImage(side, options),
                ),
            );
            const alpha = small.hasAlpha();
            const bytes = guard(() =>
                alpha
                    ? small.writeToBuffer('.png', { keep: 'none', compression: 1 })
                    : small.writeToBuffer('.jpg', { Q: 90, keep: 'none' }),
            );
            return { bytes, format: alpha ? 'png' : 'jpeg' };
        },
        close() {
            release(scope);
            current = null;
        },
    };
}

/* Whether a WebP's picture is lossless (a VP8L chunk, alone or in an extended file). */
export function webpIsLossless(bytes: Uint8Array) {
    for (let at = 12; at + 8 <= bytes.length;) {
        const kind = String.fromCharCode(...bytes.subarray(at, at + 4));
        if (kind === 'VP8L') return true;
        if (kind === 'VP8 ') return false;
        const length =
            bytes[at + 4]! |
            (bytes[at + 5]! << 8) |
            (bytes[at + 6]! << 16) |
            (bytes[at + 7]! << 24);
        if (length < 0) return false;
        at += 8 + length + (length & 1);
    }
    return false;
}

/*
 * Whether an EXIF block (JPEG's APP1 body, "Exif\0\0" first, or a bare TIFF structure) points at a
 * GPS directory with at least one entry: the core's `image_has_location` (image_edit.rs).
 */
export function exifHasGps(exif: Uint8Array) {
    let tiff = exif;
    if (tiff.length >= 6 && String.fromCharCode(...tiff.subarray(0, 6)) === 'Exif\0\0')
        tiff = tiff.subarray(6);
    const little = tiff[0] === 0x49 && tiff[1] === 0x49;
    if (!little && !(tiff[0] === 0x4d && tiff[1] === 0x4d)) return false;
    const u16 = (at: number) =>
        at >= 0 && at + 2 <= tiff.length
            ? little
                ? tiff[at]! | (tiff[at + 1]! << 8)
                : (tiff[at]! << 8) | tiff[at + 1]!
            : null;
    const u32 = (at: number) =>
        at >= 0 && at + 4 <= tiff.length
            ? little
                ? (tiff[at]! |
                      (tiff[at + 1]! << 8) |
                      (tiff[at + 2]! << 16) |
                      (tiff[at + 3]! << 24)) >>>
                  0
                : ((tiff[at]! << 24) |
                      (tiff[at + 1]! << 16) |
                      (tiff[at + 2]! << 8) |
                      tiff[at + 3]!) >>>
                  0
            : null;
    const ifd0 = u32(4);
    if (ifd0 === null) return false;
    const count = Math.min(u16(ifd0) ?? 0, 512);
    for (let entry = 0; entry < count; entry++) {
        const at = ifd0 + 2 + entry * 12;
        if (u16(at) !== 0x8825) continue;
        const gps = u32(at + 8);
        return gps !== null && (u16(gps) ?? 0) > 0;
    }
    return false;
}

/*
 * Decoding itself, where it holds more than a strip: libvips decodes a WebP whole, at full size
 * even when shrinking, into a canvas it then copies out (up to 22 bytes a pixel measured, 30 with
 * alpha; GIF planned the same, to be safe).
 */
function decodeBytes(kind: SourceKind, size: Size) {
    if (kind !== 'webp' && kind !== 'gif') return 0;
    return (size.bands === 4 ? 32 : 24) * size.width * size.height;
}

function operate(vips: Vips, scope: Scope, image: Image, operation: Operation): Image {
    switch (operation.op) {
        case 'resize': {
            const { width, height } = operation;
            if (width === image.width && height === image.height) return image.copy();
            return image.thumbnailImage(width, { height, size: 'force' });
        }
        case 'crop':
            return image.extractArea(
                operation.left,
                operation.top,
                operation.width,
                operation.height,
            );
        case 'rotate':
            return image.rot(
                operation.turns === 1 ? 'd90' : operation.turns === 2 ? 'd180' : 'd270',
            );
        case 'flip':
            return image.flip(operation.direction);
        case 'fill': {
            const { left, top, width, height, colour } = operation;
            const onto = holding(scope, image, colour);
            const max = onto.format === 'ushort' ? 65_535 : 255;
            const values = inkOf(vips, scope, onto, colour);
            if (onto.hasAlpha()) values.push(max);
            const solid = track(scope, solidOf(vips, scope, width, height, values));
            const cast = track(scope, solid.cast(onto.format));
            const typed = track(scope, cast.copy({ interpretation: onto.interpretation }));
            return onto.insert(typed, left, top);
        }
        case 'composite': {
            const { overlay, colour } = operation;
            const onto =
                image.bands < 3 || image.interpretation === 'cmyk' ? toSrgb(scope, image) : image;
            let layer = track(
                scope,
                vips.Image.newFromMemory(
                    overlay.data,
                    overlay.width,
                    overlay.height,
                    overlay.bands,
                    vips.BandFormat.uchar,
                ),
            );
            if (colour !== undefined && overlay.bands === 4 && onto.format === 'uchar') {
                const alpha = track(scope, layer.extractBand(3));
                const ink = inkOf(vips, scope, onto, colour);
                const solid = track(
                    scope,
                    solidOf(vips, scope, overlay.width, overlay.height, ink),
                );
                const cast = track(scope, solid.cast('uchar'));
                layer = track(scope, cast.bandjoin(alpha));
            } else if (overlay.bands === 4 && onto.getTypeof('icc-profile-data'))
                layer = inProfile(scope, onto, layer);
            const srgb = track(scope, layer.copy({ interpretation: 'srgb' }));
            return onto.composite2(srgb, 'over', { x: operation.left, y: operation.top });
        }
    }
}

/*
 * An overlay's sRGB samples as the same colours in the image's own profile, its alpha as it is: what an
 * emoji's colours, or any on a 16-bit image, are there. A profile libvips can't use leaves the numbers.
 */
function inProfile(scope: Scope, onto: Image, layer: Image): Image {
    try {
        const rgb = track(scope, layer.extractBand(0, { n: 3 }));
        const typed = track(scope, rgb.copy({ interpretation: 'srgb' }));
        const lab = track(scope, typed.iccImport({ input_profile: 'srgb', intent: 'relative' }));
        const owned = track(scope, lab.copy());
        owned.setBlob('icc-profile-data', onto.getBlob('icc-profile-data'));
        const made = track(scope, owned.iccExport({ depth: 8, intent: 'relative' }));
        if (made.bands !== 3) return layer;
        const plain = track(scope, made.copy());
        plain.remove('icc-profile-data');
        return track(scope, plain.bandjoin(track(scope, layer.extractBand(3))));
    } catch {
        return layer;
    }
}

const solidOf = (vips: Vips, scope: Scope, width: number, height: number, values: number[]) =>
    track(scope, vips.Image.black(width, height, { bands: values.length })).linear(
        values.map(() => 0),
        values,
    );

/*
 * A grey or CMYK image as sRGB, through its profile where it has one (its numbers mean what that says, so
 * the picture round a coloured mark stays as it was), the profile, which describes it no more, dropped.
 */
function toSrgb(scope: Scope, image: Image): Image {
    const profiled = () => {
        if (image.interpretation === 'cmyk')
            return image.iccTransform('srgb', { embedded: true, input_profile: 'cmyk' });
        if (!image.getTypeof('icc-profile-data')) return image.colourspace('srgb');
        try {
            const depth = image.format === 'ushort' ? 16 : 8;
            return image.iccTransform('srgb', { embedded: true, depth });
        } catch {
            // One libvips can't use says nothing of the numbers.
            return image.colourspace('srgb');
        }
    };
    const colour = track(scope, profiled());
    const plain = track(scope, colour.copy());
    if (plain.getTypeof('icc-profile-data')) plain.remove('icc-profile-data');
    return plain;
}

/* Red, green and blue alike. */
const isGrey = (colour: number) => colour === (colour & 255) * 0x010101;

/*
 * The image, able to hold `colour` exactly: a CMYK one is made sRGB for anything but black (all its inks) or
 * white (none), and so is a grey one whose profile says what its numbers are; any other grey one for
 * anything but a grey.
 */
function holding(scope: Scope, image: Image, colour: number): Image {
    const ends = colour === 0 || colour === 0xffffff;
    const exact =
        ends ||
        (image.interpretation !== 'cmyk' &&
            (image.bands >= 3 || (isGrey(colour) && !image.getTypeof('icc-profile-data'))));
    return exact ? image : toSrgb(scope, image);
}

/*
 * `colour` (sRGB) as the image's own samples, its alpha aside: through its colour profile where it has
 * one (the same red, not the same numbers, in a Display P3 photo), black and white always the ends of
 * its scale. A profile libvips can't use leaves the numbers as they are.
 */
function inkOf(vips: Vips, scope: Scope, image: Image, colour: number): number[] {
    const deep = image.format === 'ushort';
    const max = deep ? 65_535 : 255;
    const rgb = [(colour >> 16) & 255, (colour >> 8) & 255, colour & 255];
    if (image.interpretation === 'cmyk') return rgb.concat(0).map(() => (colour === 0 ? max : 0));
    const plain = (image.bands < 3 ? rgb.slice(0, 1) : rgb).map((value) => (value / 255) * max);
    if (colour === 0 || colour === 0xffffff || image.bands < 3) return plain;
    if (!image.getTypeof('icc-profile-data')) return plain;
    try {
        const pixel = track(
            scope,
            vips.Image.newFromMemory(new Uint8Array(rgb), 1, 1, 3, vips.BandFormat.uchar),
        );
        const typed = track(scope, pixel.copy({ interpretation: 'srgb' }));
        const lab = track(scope, typed.iccImport({ input_profile: 'srgb', intent: 'relative' }));
        const owned = track(scope, lab.copy());
        owned.setBlob('icc-profile-data', image.getBlob('icc-profile-data'));
        const made = track(scope, owned.iccExport({ depth: deep ? 16 : 8, intent: 'relative' }));
        // Copied out whole: getpoint reads a view of the heap that is stale once the heap has grown.
        const bytes = new Uint8Array(made.writeToMemory() as Uint8Array);
        const value = Array.from(deep ? new Uint16Array(bytes.buffer) : bytes);
        return value.length === 3 ? value : plain;
    } catch {
        return plain;
    }
}

/* libvips's errors (a damaged file met while decoding) as a refusal; an abort of the module stays itself. */
function guard<T>(work: () => T): T {
    try {
        return work();
    } catch (error) {
        if (error instanceof ImageRefused) throw error;
        // libvips's errors come as [type, message], not as an Error.
        const text = error instanceof Error ? `${error.name}${error.message}` : String(error);
        /*
         * The heap's cap reached after all (an allocation past it fails): refused, not damaged.
         * libwebp says only that it couldn't encode, which past the plan's checks is the heap.
         */
        if (/out of memory|unable to allocate|webpsave: unable to encode/i.test(text))
            throw new ImageRefused('too-much-memory');
        // A C++ exception that isn't libvips's own is the binding's allocation failing (std::bad_alloc).
        if (typeof WebAssembly.Exception === 'function' && error instanceof WebAssembly.Exception)
            throw new ImageRefused('too-much-memory');
        if (error instanceof Error && /^(RuntimeError|Aborted)/.test(text)) throw error;
        throw new ImageRefused('damaged');
    }
}
