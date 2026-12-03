import { addExif, keptExif } from './details';
import { RESULT_MAX_BYTES } from '@/lib/tools/protocol';
import { EditRefused, engineOperations, onlyCrop } from './edit-apply';
import type { TextDrawing } from './edit-draw';
import { editSize, type EditOp } from './edit-ops';
import { ImageRefused, openBytes, type Opened, type Vips } from './engine';
import { cropJpeg } from './jpeg-crop';
import type { ConvertFormat } from './limits';

/*
 * The editor's save, in the image worker (and in Node for the tests): the recorded operations on
 * the image at full resolution, then the result and its thumbnail. A crop alone of a JPEG keeps its
 * blocks as they are where the box keeps to their grid (jpeg-crop.ts), read back with libvips before
 * it is trusted and its thumbnail made from it, and so does a save of the photo as it is (the checkbox alone changed);
 * anything else goes through the image module, every redaction a solid fill and every mark drawn on,
 * with nothing kept but the colour profile. Then, unless the person asked for the details to go, the
 * EXIF rebuilt from the source's (details.ts) is put in, the pixels not touched again.
 */

export type EditRender = {
    image: Opened;
    /* The file libvips read, or null for pixels the browser decoded (a HEIC). */
    bytes: Uint8Array | null;
    /* The source's EXIF block (`exifBlock`), or null when it has none. */
    exif: Uint8Array | null;
    ops: readonly EditOp[];
    /* Remove location and camera details: nothing but the colour profile is kept. */
    removeDetails: boolean;
    /* The file being written has a video beside its picture (isMotionPhoto), which this save would lose. */
    motion: boolean;
    format: ConvertFormat;
    maxPixels: number;
    thumbnail: { edge: number; maxBytes: number };
    /* The most the finished file may be, its details included (a tool run's result by default). */
    maxBytes?: number;
};

export function renderEdit(
    vips: Vips,
    {
        image,
        bytes,
        exif,
        ops,
        removeDetails,
        motion,
        format,
        maxPixels,
        thumbnail: thumb,
        maxBytes = RESULT_MAX_BYTES,
    }: EditRender,
    text?: TextDrawing,
    onProgress?: (fraction: number) => void,
) {
    // As a cleaned copy is refused: the save would be the picture without its video.
    if (motion && removeDetails) throw new EditRefused('motion');
    const size = editSize(image.upright.width, image.upright.height, ops);
    if (!size) throw new EditRefused('invalid');
    const details = removeDetails ? null : keptExif(exif, size.width, size.height);
    const finished = (made: Uint8Array) => {
        const out = details ? addExif(made, details) : made;
        // Never saved without what the person was told is kept.
        if (!out) throw new EditRefused('invalid');
        if (out.byteLength > maxBytes) throw new ImageRefused('too-large');
        return out;
    };
    // Nothing drawn, turned or resized: a crop, or the whole photo.
    const crop =
        image.kind !== 'jpeg' || format !== 'jpeg'
            ? null
            : ops.length
              ? onlyCrop(ops)
              : { left: 0, top: 0, ...image.upright };
    if (crop && bytes) {
        const cut = cropJpeg(bytes, crop, image.orientation);
        if (cut) {
            // Read back with libvips: the thumbnail is the cut's, and a cut libvips can't read is never saved.
            try {
                const back = openBytes(vips, cut, maxPixels);
                try {
                    if (back.width === size.width && back.height === size.height) {
                        const small = back.thumbnail(thumb.edge, thumb.maxBytes);
                        return { made: finished(cut), thumbnail: small, lossless: true, size };
                    }
                } finally {
                    back.close();
                }
            } catch (error) {
                if (!(error instanceof ImageRefused)) throw error;
            }
        }
    }
    image.apply(engineOperations(ops, image.upright, text));
    const made = image.encode({ format, metadata: 'profile-only', maxBytes }, onProgress);
    const small = image.thumbnail(thumb.edge, thumb.maxBytes);
    return { made: finished(made), thumbnail: small, lossless: false, size };
}
