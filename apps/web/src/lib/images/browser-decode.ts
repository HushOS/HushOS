import { imageSize } from '@/lib/images-pdf/dimensions';
import { ImageRefused, type Pixels } from './engine';
import { heifExtras } from './heif';

/*
 * HEIC, AVIF and BMP through the browser's own decoders, in the image worker: libvips in this
 * build reads none of them, and HEIC opens only where the browser decodes it (WebKit), the owner's
 * decision of 2026-10-19 (no HEVC decoder of HushOS's own). `createImageBitmap` decodes upright
 * (irot and imir applied); the pixels are read back a strip at a time, so no canvas is larger than
 * a strip (iPhone Safari draws no canvas past about 16.7 million pixels, and a 48 MP photo is three
 * times that). A wide-gamut photo is drawn in Display P3, so its colours are not clipped to sRGB,
 * and tagged with its own profile (or libvips's Display P3 one). Its Exif block is kept.
 *
 * The encoded bytes are wrapped in a Blob for the decoder, the exposure One PDF's decoder has had
 * since (b): one image at a time, no larger than CONVERT_MAX_BYTES (64 MiB), well under the size
 * Chromium keeps a Blob in memory.
 */

/* Pixels read back per strip, at most: 4 million (16 MB of RGBA). */
const STRIP_PIXELS = 4_000_000;
const STRIP_WIDTH_MAX = 4_096;

export class BrowserCannotDecode extends Error {}

export async function decodeInBrowser(
    bytes: Uint8Array,
    heif: boolean,
    maxPixels: number,
    p3Profile: () => Uint8Array,
): Promise<Pixels> {
    // The size from the file's own header, before the browser decodes a pixel: past the cap, or
    // unreadable, the image is refused here; a decoder handed it would allocate it all first.
    const declared = imageSize(bytes);
    if (!declared) throw new ImageRefused('damaged');
    if (declared.width * declared.height > maxPixels) throw new RangeError('too-many-pixels');
    const extras = heif ? heifExtras(bytes) : { icc: null, wide: false, exif: null };
    let bitmap: ImageBitmap;
    try {
        bitmap = await createImageBitmap(new Blob([bytes as Uint8Array<ArrayBuffer>]), {
            imageOrientation: 'from-image',
        });
    } catch {
        throw new BrowserCannotDecode();
    }
    try {
        const { width, height } = bitmap;
        if (!(width > 0 && height > 0)) throw new BrowserCannotDecode();
        if (width * height > maxPixels) throw new RangeError('too-many-pixels');
        const wide = extras.wide && supportsP3();
        const stripWidth = Math.min(width, STRIP_WIDTH_MAX);
        const stripHeight = Math.max(1, Math.min(height, Math.floor(STRIP_PIXELS / stripWidth)));
        const canvas = new OffscreenCanvas(stripWidth, stripHeight);
        const context = canvas.getContext('2d', {
            willReadFrequently: true,
            ...(wide ? { colorSpace: 'display-p3' as const } : {}),
        });
        if (!context) throw new BrowserCannotDecode();
        const rgba = new Uint8Array(width * height * 4);
        let opaque = true;
        try {
            for (let top = 0; top < height; top += stripHeight) {
                const rows = Math.min(stripHeight, height - top);
                for (let left = 0; left < width; left += stripWidth) {
                    const columns = Math.min(stripWidth, width - left);
                    context.clearRect(0, 0, stripWidth, stripHeight);
                    context.drawImage(bitmap, left, top, columns, rows, 0, 0, columns, rows);
                    const data = context.getImageData(
                        0,
                        0,
                        columns,
                        rows,
                        wide ? { colorSpace: 'display-p3' } : undefined,
                    ).data;
                    for (let row = 0; row < rows; row++) {
                        const from = row * columns * 4;
                        const line = data.subarray(from, from + columns * 4);
                        rgba.set(line, ((top + row) * width + left) * 4);
                        if (opaque)
                            for (let i = 3; i < line.length; i += 4)
                                if (line[i] !== 255) {
                                    opaque = false;
                                    break;
                                }
                    }
                }
            }
        } finally {
            canvas.width = canvas.height = 0;
        }
        const data = opaque ? dropAlpha(rgba, width * height) : rgba;
        return {
            data,
            width,
            height,
            bands: opaque ? 3 : 4,
            // A wide photo's own profile when it is Display P3's; else libvips's. An sRGB drawing needs none.
            icc: wide ? (extras.icc ?? p3Profile()) : null,
            exif: extras.exif,
        };
    } finally {
        bitmap.close();
    }
}

/*
 * An opaque image's RGBA made RGB where it lies (each pixel moves down, never past one not yet
 * read), handed on as the front of the same buffer: no second full-size array beside the first.
 */
export function dropAlpha(rgba: Uint8Array, pixels: number) {
    for (let i = 0, j = 0; i < pixels; i++, j += 3) {
        rgba[j] = rgba[i * 4]!;
        rgba[j + 1] = rgba[i * 4 + 1]!;
        rgba[j + 2] = rgba[i * 4 + 2]!;
    }
    return rgba.subarray(0, pixels * 3);
}

let p3: boolean | null = null;
function supportsP3() {
    if (p3 !== null) return p3;
    try {
        const context = new OffscreenCanvas(1, 1).getContext('2d', { colorSpace: 'display-p3' });
        // Not in TypeScript's library yet: Chrome and WebKit say which space a context draws in.
        const attributes = (
            context as unknown as { getContextAttributes?: () => { colorSpace?: string } } | null
        )?.getContextAttributes?.();
        p3 = attributes?.colorSpace === 'display-p3';
    } catch {
        p3 = false;
    }
    return p3;
}
