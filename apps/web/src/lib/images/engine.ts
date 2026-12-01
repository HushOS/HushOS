import type VipsFactory from 'wasm-vips';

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
    constructor(readonly reason: 'damaged' | 'too-many-pixels' | 'too-large') {
        super(reason);
    }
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
    /* RGBA pixels (unpremultiplied) drawn over the image at left, top: annotations, redaction boxes. */
    | { op: 'composite'; overlay: Pixels; left: number; top: number };

export type EncodeOptions = {
    format: ImageFormat;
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

type Scope = { made: Image[] };

function track<T extends Image>(scope: Scope, image: T): T {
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
    apply(operations: readonly Operation[]): void;
    encode(options: EncodeOptions, onProgress?: (fraction: number) => void): Uint8Array;
    /* A small sRGB WebP of the result for Drive's thumbnail; null when none fits `maxBytes`. */
    thumbnail(edge: number, maxBytes: number): Uint8Array | null;
    close(): void;
};

/*
 * Opens an image libvips decodes (JPEG, PNG, WebP, GIF's first frame) from its bytes. Only the
 * header is read here: an image past `maxPixels` is refused before a pixel is decoded.
 */
export function openBytes(vips: Vips, bytes: Uint8Array, maxPixels: number): Opened {
    const kind = sniffImage(bytes);
    if (!VIPS_KINDS.has(kind)) throw new ImageRefused('damaged');
    const scope: Scope = { made: [] };
    try {
        const header = track(scope, openHeader(vips, bytes));
        checkPixels(header.width, header.height, maxPixels);
        const orientation = header.getTypeof('orientation') ? header.getInt('orientation') : 1;
        const swapped = orientation >= 5 && orientation <= 8;
        const subsample =
            kind === 'jpeg' && header.getTypeof('jpeg-chroma-subsample')
                ? header.getString('jpeg-chroma-subsample')
                : null;
        return opened(vips, scope, header, {
            kind,
            bytes,
            upright: swapped
                ? { width: header.height, height: header.width }
                : { width: header.width, height: header.height },
            // The source's chroma subsampling for a JPEG; 4:2:0 for a lossy WebP-like source, 4:4:4 for a lossless one.
            subsampleJpeg: subsample ? !subsample.startsWith('4:4:4') : kind === 'webp',
            lossless: kind === 'png' || kind === 'gif',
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
    const scope: Scope = { made: [] };
    try {
        const raw = track(
            scope,
            vips.Image.newFromMemory(
                pixels.data,
                pixels.width,
                pixels.height,
                pixels.bands,
                vips.BandFormat.uchar,
            ),
        );
        const image = track(scope, raw.copy({ interpretation: 'srgb' }));
        if (pixels.icc) image.setBlob('icc-profile-data', pixels.icc);
        if (pixels.exif) image.setBlob('exif-data', pixels.exif);
        return opened(vips, scope, image, {
            kind: from,
            bytes: null,
            upright: { width: pixels.width, height: pixels.height },
            subsampleJpeg: from === 'heif',
            lossless: from === 'bmp',
        });
    } catch (error) {
        release(scope);
        throw error;
    }
}

function openHeader(vips: Vips, bytes: Uint8Array) {
    try {
        // Lazy: the header now, the pixels only when something asks for them.
        return vips.Image.newFromBuffer(bytes, '', { fail_on: 'truncated' });
    } catch {
        throw new ImageRefused('damaged');
    }
}

function checkPixels(width: number, height: number, maxPixels: number) {
    if (!(width > 0 && height > 0)) throw new ImageRefused('damaged');
    if (width * height > maxPixels) throw new ImageRefused('too-many-pixels');
}

function opened(
    vips: Vips,
    scope: Scope,
    source: Image,
    info: {
        kind: SourceKind;
        bytes: Uint8Array | null;
        upright: { width: number; height: number };
        subsampleJpeg: boolean;
        lossless: boolean;
    },
): Opened {
    let current: Image | null = null;
    // Upright first: from the file by libvips's autorot, or as the browser drew it.
    function base() {
        if (current) return current;
        current = info.bytes
            ? track(
                  scope,
                  guard(() => source.autorot()),
              )
            : source;
        return current;
    }
    return {
        width: source.width,
        height: source.height,
        kind: info.kind,
        upright: info.upright,
        apply(operations) {
            for (const operation of operations) {
                const image: Image = base();
                current = track(
                    scope,
                    guard(() => operate(vips, scope, image, operation, info.bytes)),
                );
            }
            // Made once, in memory: encoding and the thumbnail both read it (a resize from the file is read in order, once).
            if (operations.length) {
                const made: Image = base();
                current = track(
                    scope,
                    guard(() => made.copyMemory()),
                );
            }
        },
        encode(options, onProgress) {
            let image: Image = base();
            if (options.format === 'jpeg' && image.hasAlpha())
                image = track(
                    scope,
                    guard(() => image.flatten({ background: [255, 255, 255] })),
                );
            if (options.metadata === 'keep') {
                // The pixels are upright now: the tag says so, whatever the source's said.
                image = track(
                    scope,
                    guard(() => image.copy()),
                );
                image.setInt('orientation', 1);
            }
            let last = 0;
            if (onProgress)
                image.onProgress = (percent: number) => {
                    if (percent - last < 5 && percent < 100) return;
                    last = percent;
                    onProgress(percent / 100);
                };
            const keep = options.metadata === 'keep' ? 'all' : 'icc';
            const encoded = guard(() => {
                if (options.format === 'jpeg')
                    return image.writeToBuffer('.jpg', {
                        Q: QUALITY,
                        subsample_mode: info.subsampleJpeg ? 'on' : 'off',
                        keep,
                    });
                if (options.format === 'png') return image.writeToBuffer('.png', { keep });
                // Effort 2 of 6: the same size as libwebp's default (4) for photos, two to five times faster single-threaded.
                return image.writeToBuffer(
                    '.webp',
                    info.lossless
                        ? { lossless: true, effort: 2, keep }
                        : { Q: QUALITY, effort: 2, keep },
                );
            });
            return encoded;
        },
        thumbnail(edge, maxBytes) {
            try {
                const image: Image = base();
                const small = track(
                    scope,
                    image.thumbnailImage(edge, {
                        height: edge,
                        size: 'down',
                        output_profile: 'srgb',
                    }),
                );
                for (const Q of [80, 60, 40]) {
                    const bytes = small.writeToBuffer('.webp', { Q, keep: 'none' });
                    if (bytes.byteLength <= maxBytes) return bytes;
                }
                return null;
            } catch {
                return null;
            }
        },
        close() {
            release(scope);
            current = null;
        },
    };
}

function operate(
    vips: Vips,
    scope: Scope,
    image: Image,
    operation: Operation,
    bytes: Uint8Array | null,
): Image {
    switch (operation.op) {
        case 'resize': {
            const { width, height } = operation;
            if (width === image.width && height === image.height) return image.copy();
            // From the file when nothing else came first: JPEG shrinks while it decodes, so a
            // 48 MP photo never needs its full size in memory.
            if (bytes && image === scope.made[1])
                return vips.Image.thumbnailBuffer(bytes, width, {
                    height,
                    size: 'force',
                    fail_on: 'truncated',
                });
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
        case 'composite': {
            const { overlay } = operation;
            const layer = track(
                scope,
                vips.Image.newFromMemory(
                    overlay.data,
                    overlay.width,
                    overlay.height,
                    overlay.bands,
                    vips.BandFormat.uchar,
                ),
            );
            const srgb = track(scope, layer.copy({ interpretation: 'srgb' }));
            return image.composite2(srgb, 'over', { x: operation.left, y: operation.top });
        }
    }
}

/* libvips's errors (a damaged file met while decoding) as a refusal; an abort of the module stays itself. */
function guard<T>(work: () => T): T {
    try {
        return work();
    } catch (error) {
        if (error instanceof ImageRefused) throw error;
        if (
            error instanceof Error &&
            /^(RuntimeError|Aborted)/.test(`${error.name}${error.message}`)
        )
            throw error;
        throw new ImageRefused('damaged');
    }
}
