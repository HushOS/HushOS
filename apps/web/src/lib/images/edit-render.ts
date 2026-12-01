import { EditRefused, engineOperations, onlyCrop, type DrawText } from './edit-apply';
import { editSize, type EditOp } from './edit-ops';
import { ImageRefused, openBytes, type Opened, type Vips } from './engine';
import { cropJpeg } from './jpeg-crop';
import type { ConvertFormat } from './limits';

/*
 * The editor's save, in the image worker (and in Node for the tests): the recorded operations on
 * the image at full resolution, then the result and its thumbnail. A crop alone of a JPEG keeps its
 * blocks as they are where the box keeps to their grid (jpeg-crop.ts), read back with libvips before
 * it is trusted and its thumbnail made from it; anything else goes through the image module, every
 * redaction a solid fill and every mark drawn on, with nothing kept but the colour profile.
 */

export type EditRender = {
    image: Opened;
    /* The file libvips read, or null for pixels the browser decoded (a HEIC). */
    bytes: Uint8Array | null;
    ops: readonly EditOp[];
    format: ConvertFormat;
    maxPixels: number;
    thumbnail: { edge: number; maxBytes: number };
};

export function renderEdit(
    vips: Vips,
    { image, bytes, ops, format, maxPixels, thumbnail: thumb }: EditRender,
    drawText?: DrawText,
    onProgress?: (fraction: number) => void,
) {
    const size = editSize(image.upright.width, image.upright.height, ops);
    if (!size) throw new EditRefused('invalid');
    const crop = image.kind === 'jpeg' && format === 'jpeg' && bytes ? onlyCrop(ops) : null;
    if (crop && bytes) {
        const cut = cropJpeg(bytes, crop, image.orientation);
        if (cut) {
            // Read back with libvips: the thumbnail is the cut's, and a cut libvips can't read is never saved.
            try {
                const back = openBytes(vips, cut, maxPixels);
                try {
                    if (back.width === size.width && back.height === size.height) {
                        const small = back.thumbnail(thumb.edge, thumb.maxBytes);
                        return { made: cut, thumbnail: small, lossless: true, size };
                    }
                } finally {
                    back.close();
                }
            } catch (error) {
                if (!(error instanceof ImageRefused)) throw error;
            }
        }
    }
    image.apply(engineOperations(ops, image.upright, drawText));
    const made = image.encode({ format, metadata: 'profile-only' }, onProgress);
    const small = image.thumbnail(thumb.edge, thumb.maxBytes);
    return { made, thumbnail: small, lossless: false, size };
}
