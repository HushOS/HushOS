import { textFont } from './edit-draw';
import {
    arrowWings,
    EDIT_RGB,
    editSize,
    HIGHLIGHT_ALPHA,
    type Annotation,
    type EditOp,
    type Rect,
    type Size,
} from './edit-ops';
import type { JpegGrid } from './jpeg-crop';

/*
 * The image editor's screen (docs/editing-design.md, section 2, "On screen"): the image module's
 * small sRGB copy, with the recorded operations played over it on canvases at that size, so what the
 * person sees is what the save makes at full resolution. Nothing here is saved: the save renders the
 * same list from the original (edit-render.ts).
 */

const rgb = (colour: keyof typeof EDIT_RGB) => `rgb(${EDIT_RGB[colour].join(' ')})`;

function canvasOf(width: number, height: number) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    return { canvas, context: canvas.getContext('2d')! };
}

/* An annotation drawn on a 2D context whose units are the image's full-resolution pixels. */
export function drawAnnotation(context: CanvasRenderingContext2D, annotation: Annotation) {
    context.save();
    switch (annotation.op) {
        case 'arrow': {
            context.strokeStyle = rgb(annotation.colour);
            context.lineWidth = annotation.stroke;
            context.lineCap = 'round';
            context.lineJoin = 'round';
            context.beginPath();
            context.moveTo(annotation.x1, annotation.y1);
            context.lineTo(annotation.x2, annotation.y2);
            if (annotation.x1 !== annotation.x2 || annotation.y1 !== annotation.y2)
                for (const [x, y] of arrowWings(annotation)) {
                    context.moveTo(annotation.x2, annotation.y2);
                    context.lineTo(x, y);
                }
            context.stroke();
            break;
        }
        case 'box':
            context.strokeStyle = rgb(annotation.colour);
            context.lineWidth = annotation.stroke;
            context.lineJoin = 'miter';
            context.strokeRect(
                annotation.left,
                annotation.top,
                annotation.width,
                annotation.height,
            );
            break;
        case 'highlight': {
            context.globalAlpha = HIGHLIGHT_ALPHA;
            context.strokeStyle = rgb(annotation.colour);
            context.fillStyle = rgb(annotation.colour);
            context.lineWidth = annotation.stroke;
            context.lineCap = 'round';
            context.lineJoin = 'round';
            const [first, ...rest] = annotation.points;
            if (!first) break;
            if (!rest.length) {
                context.beginPath();
                context.arc(first[0], first[1], annotation.stroke / 2, 0, Math.PI * 2);
                context.fill();
                break;
            }
            context.beginPath();
            context.moveTo(first[0], first[1]);
            for (const [x, y] of rest) context.lineTo(x, y);
            context.stroke();
            break;
        }
        case 'text':
            context.fillStyle = rgb(annotation.colour);
            context.font = textFont(annotation.size);
            context.textBaseline = 'top';
            context.fillText(annotation.text, annotation.x, annotation.y);
            break;
    }
    context.restore();
}

export type Screen = {
    canvas: HTMLCanvasElement;
    /* The image's full-resolution size after the operations: what the save makes. */
    size: Size;
};

/*
 * The screen's copy with `ops` played over it. `source`: the image's upright full-resolution size,
 * which the bitmap shows smaller.
 */
export function drawScreen(bitmap: ImageBitmap, source: Size, ops: readonly EditOp[]): Screen {
    let { canvas, context } = canvasOf(bitmap.width, bitmap.height);
    context.drawImage(bitmap, 0, 0);
    let size = source;
    for (const op of ops) {
        const kx = canvas.width / size.width;
        const ky = canvas.height / size.height;
        const next = editSize(size.width, size.height, [op]);
        if (!next) break;
        switch (op.op) {
            case 'crop': {
                const made = canvasOf(op.width * kx, op.height * ky);
                made.context.drawImage(
                    canvas,
                    op.left * kx,
                    op.top * ky,
                    op.width * kx,
                    op.height * ky,
                    0,
                    0,
                    made.canvas.width,
                    made.canvas.height,
                );
                ({ canvas, context } = made);
                break;
            }
            case 'rotate': {
                const odd = op.turns % 2 === 1;
                const made = canvasOf(
                    odd ? canvas.height : canvas.width,
                    odd ? canvas.width : canvas.height,
                );
                const c = made.context;
                if (op.turns === 1) c.translate(made.canvas.width, 0);
                if (op.turns === 2) c.translate(made.canvas.width, made.canvas.height);
                if (op.turns === 3) c.translate(0, made.canvas.height);
                c.rotate((op.turns * Math.PI) / 2);
                c.drawImage(canvas, 0, 0);
                ({ canvas, context } = made);
                break;
            }
            case 'flip': {
                const made = canvasOf(canvas.width, canvas.height);
                const c = made.context;
                if (op.direction === 'horizontal') {
                    c.translate(made.canvas.width, 0);
                    c.scale(-1, 1);
                } else {
                    c.translate(0, made.canvas.height);
                    c.scale(1, -1);
                }
                c.drawImage(canvas, 0, 0);
                ({ canvas, context } = made);
                break;
            }
            case 'resize': {
                // Never more detail on screen than the save will have.
                if (canvas.width > op.width || canvas.height > op.height) {
                    const made = canvasOf(
                        Math.min(canvas.width, op.width),
                        Math.min(canvas.height, op.height),
                    );
                    made.context.drawImage(canvas, 0, 0, made.canvas.width, made.canvas.height);
                    ({ canvas, context } = made);
                }
                break;
            }
            case 'redact':
                context.fillStyle = rgb(op.colour);
                context.fillRect(op.left * kx, op.top * ky, op.width * kx, op.height * ky);
                break;
            default:
                context.save();
                context.scale(kx, ky);
                drawAnnotation(context, op);
                context.restore();
        }
        size = next;
    }
    return { canvas, size };
}

/* Crop ratios, width over height, in the image's own orientation (a portrait image's 4:3 is 3 wide, 4 tall). */
export const CROP_RATIOS = [
    { label: 'Free', ratio: null },
    { label: 'Square', ratio: 1 },
    { label: '4:3', ratio: 4 / 3 },
    { label: '3:2', ratio: 3 / 2 },
    { label: '16:9', ratio: 16 / 9 },
] as const;

/* A ratio as the image's orientation takes it. */
export function orientedRatio(ratio: number | null, size: Size) {
    if (ratio === null) return null;
    return size.height > size.width ? 1 / ratio : ratio;
}

/* The largest box of `ratio` centred in the image. */
export function fitRatio(size: Size, ratio: number | null): Rect {
    if (ratio === null) return { left: 0, top: 0, width: size.width, height: size.height };
    let width = size.width;
    let height = Math.round(width / ratio);
    if (height > size.height) {
        height = size.height;
        width = Math.round(height * ratio);
    }
    width = Math.max(1, Math.min(size.width, width));
    height = Math.max(1, Math.min(size.height, height));
    return {
        left: Math.floor((size.width - width) / 2),
        top: Math.floor((size.height - height) / 2),
        width,
        height,
    };
}

/*
 * A crop box kept to a JPEG's block grid, so the save keeps its pixels as they are (jpeg-crop.ts):
 * each cut edge moved to the nearest block line (a few pixels at most), an edge at the image's own
 * edge left there. `offset`: where the image on screen sits in the source, after the crops before
 * this one. The box as it was when it can't be kept to the grid (an offset off the grid, a box
 * smaller than a block).
 */
export function snapCrop(
    box: Rect,
    offset: { left: number; top: number },
    grid: JpegGrid,
    current: Size,
): Rect {
    const axis = (
        start: number,
        length: number,
        origin: number,
        cell: number,
        extent: number,
        whole: number,
    ) => {
        if (origin % cell !== 0) return null;
        const lo = origin;
        const hi = origin + extent;
        const a0 = origin + start;
        const a1 = a0 + length;
        let s = Math.round(a0 / cell) * cell;
        s = Math.max(lo, Math.min(s, Math.floor((hi - 1) / cell) * cell));
        // The image's own edge, where it is on screen, is no cut: kept.
        let e = hi === whole && a1 > whole - cell / 2 ? whole : Math.round(a1 / cell) * cell;
        if (e > hi) e = hi === whole ? whole : Math.floor(hi / cell) * cell;
        if (e <= s) return null;
        return [s - origin, e - s] as const;
    };
    const x = axis(box.left, box.width, offset.left, grid.width, current.width, grid.imageWidth);
    const y = axis(box.top, box.height, offset.top, grid.height, current.height, grid.imageHeight);
    if (!x || !y) return box;
    return { left: x[0], top: y[0], width: x[1], height: y[1] };
}

/* Where the image on screen starts in the source when everything so far is a crop; null otherwise. */
export function cropOffset(ops: readonly EditOp[]) {
    let left = 0;
    let top = 0;
    for (const op of ops) {
        if (op.op !== 'crop') return null;
        left += op.left;
        top += op.top;
    }
    return { left, top };
}
