import { annotationOverlays, TextUndrawable, type TextDrawing } from './edit-draw';
import type { Operation } from './engine';
import { editSize, type EditOp, type Rect, type Size } from './edit-ops';

/*
 * The editor's operations as the image module's (engine.ts `apply`): crops, turns, flips and
 * resizes as they are, a redaction as a solid fill (`fill`, opaque, every band replaced), and each
 * annotation as the overlay tiles edit-draw.ts makes, placed on the image as it is at that step.
 * One pipeline: the editor brings no second one (docs/file-tools-design.md, "The image module").
 */

/* The most overlay bytes one edit may hand the module: they sit in its heap beside the image. */
export const OVERLAY_MAX_BYTES = 128 * 1024 * 1024;

export class EditRefused extends Error {
    constructor(readonly reason: 'invalid' | 'too-much-memory' | 'text' | 'motion') {
        super(reason);
    }
}

export function engineOperations(
    ops: readonly EditOp[],
    start: Size,
    text?: TextDrawing,
): Operation[] {
    if (!editSize(start.width, start.height, ops)) throw new EditRefused('invalid');
    const out: Operation[] = [];
    let size = start;
    let overlayBytes = 0;
    for (const op of ops) {
        switch (op.op) {
            case 'crop':
                out.push({
                    op: 'crop',
                    left: op.left,
                    top: op.top,
                    width: op.width,
                    height: op.height,
                });
                break;
            case 'rotate':
                out.push({ op: 'rotate', turns: op.turns });
                break;
            case 'flip':
                out.push({ op: 'flip', direction: op.direction });
                break;
            case 'resize':
                out.push({ op: 'resize', width: op.width, height: op.height });
                break;
            case 'redact':
                out.push({
                    op: 'fill',
                    left: op.left,
                    top: op.top,
                    width: op.width,
                    height: op.height,
                    colour: op.colour,
                });
                break;
            default:
                for (const overlay of overlaysOf(op, size, text)) {
                    overlayBytes += overlay.data.byteLength;
                    if (overlayBytes > OVERLAY_MAX_BYTES) throw new EditRefused('too-much-memory');
                    out.push({
                        op: 'composite',
                        left: overlay.left,
                        top: overlay.top,
                        // Letters with colours of their own (an emoji) keep them; the rest is the mark's, exactly.
                        colour: overlay.ownColours ? undefined : op.colour,
                        overlay: {
                            data: overlay.data,
                            width: overlay.width,
                            height: overlay.height,
                            bands: 4,
                            icc: null,
                            exif: null,
                        },
                    });
                }
        }
        size = editSize(size.width, size.height, [op])!;
    }
    return out;
}

/*
 * The one crop an edit of nothing but crops comes to, in the source's upright pixels; null when the
 * edit does anything else (a redaction, a turn, a mark): only a crop alone may be lossless.
 */
export function onlyCrop(ops: readonly EditOp[]): Rect | null {
    if (ops.length === 0) return null;
    let rect: Rect | null = null;
    for (const op of ops) {
        if (op.op !== 'crop') return null;
        rect = rect
            ? {
                  left: rect.left + op.left,
                  top: rect.top + op.top,
                  width: op.width,
                  height: op.height,
              }
            : { left: op.left, top: op.top, width: op.width, height: op.height };
    }
    return rect;
}

/* An annotation's overlays, a text that can't be drawn refused in the module's words. */
function* overlaysOf(...args: Parameters<typeof annotationOverlays>) {
    try {
        yield* annotationOverlays(...args);
    } catch (error) {
        if (error instanceof TextUndrawable) throw new EditRefused('text');
        throw error;
    }
}
