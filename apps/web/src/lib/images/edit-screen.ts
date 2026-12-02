import { drawText, measuredInk, textFont } from './edit-draw';
import { isMark, mapped, mapScale, markMaps, upright, type MarkMap, type Spot } from './edit-marks';
import {
    arrowWings,
    colourHex,
    HIGHLIGHT_ALPHA,
    type Annotation,
    type EditOp,
    type Rect,
    type Size,
} from './edit-ops';
import type { JpegGrid } from './jpeg-crop';

/*
 * The image editor's screen (docs/editing-design.md, section 2, "On screen"): the image module's
 * small sRGB copy, with the recorded operations played over it on one canvas at that size, so what the
 * person sees is what the save makes at full resolution. Nothing here is saved: the save renders the
 * same list from the original (edit-render.ts).
 */

/* An annotation drawn on a 2D context whose units are the image's full-resolution pixels. */
export function drawAnnotation(context: CanvasRenderingContext2D, annotation: Annotation) {
    if (annotation.op === 'text') return drawText(context, annotation);
    context.save();
    const { a, b, c, d, e, f } = upright(annotation);
    context.transform(a, b, c, d, e, f);
    switch (annotation.op) {
        case 'arrow': {
            context.strokeStyle = colourHex(annotation.colour);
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
            context.strokeStyle = colourHex(annotation.colour);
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
            context.strokeStyle = colourHex(annotation.colour);
            context.fillStyle = colourHex(annotation.colour);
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
    }
    context.restore();
}

let measuring: CanvasRenderingContext2D | null = null;
type TextOp = Extract<EditOp, { op: 'text' }>;

/* Text measured in the font it is drawn in, `size` pixels tall. */
export function measureText(text: string, size: number) {
    measuring ??= document.createElement('canvas').getContext('2d')!;
    measuring.font = textFont(size);
    measuring.textBaseline = 'top';
    return measuring.measureText(text);
}

/* How wide a text mark's widest line is, in its own pixels: its outline and what a press on it finds. */
const measured = new WeakMap<TextOp, number>();
export function textWidth(op: TextOp) {
    let width = measured.get(op);
    if (width === undefined) {
        width = Math.max(...op.text.split('\n').map((line) => measureText(line, op.size).width));
        measured.set(op, width);
    }
    return width;
}

/* Where a text's letters are, as the save will draw them: what a redaction over it may hide. */
export function textInk(op: TextOp) {
    measuring ??= document.createElement('canvas').getContext('2d')!;
    return measuredInk(measuring, op);
}

/*
 * One picture's drawing. `draw` plays `ops` (a list the rules take) over the screen's copy onto `target`,
 * sized for them: every crop, turn, flip and resize as one transform of the copy, then each mark in its
 * own pixels carried the same way, in its place. Drawn in one go, so a redaction being replaced is never
 * off the screen in between. `changing`: the mark being dragged, typed or tried in a colour; what is
 * under it is kept as drawn, so each frame redraws it and what lies over it alone.
 */
export function screenPainter(bitmap: ImageBitmap, source: Size) {
    let kept: { canvas: HTMLCanvasElement; under: readonly EditOp[] } | null = null;

    const paint = (
        context: CanvasRenderingContext2D,
        scale: Spot,
        ops: readonly EditOp[],
        maps: readonly MarkMap[],
        from: number,
        to: number,
    ) => {
        for (let index = from; index < to; index++) {
            const op = ops[index]!;
            const map = maps[index]!;
            if (!isMark(op)) continue;
            if (op.op === 'redact') {
                // Exactly as large as it is, a pixel it covers in part covered in part: rounded out, a
                // narrow one would look whole after a resize that leaves little of it in the file.
                const a = mapped(map, op.left, op.top);
                const b = mapped(map, op.left + op.width, op.top + op.height);
                const left = Math.min(a.x, b.x) * scale.x;
                const top = Math.min(a.y, b.y) * scale.y;
                context.fillStyle = colourHex(op.colour);
                context.fillRect(
                    left,
                    top,
                    Math.max(a.x, b.x) * scale.x - left,
                    Math.max(a.y, b.y) * scale.y - top,
                );
                continue;
            }
            context.save();
            context.setTransform(
                map.a * scale.x,
                map.b * scale.y,
                map.c * scale.x,
                map.d * scale.y,
                map.e * scale.x,
                map.f * scale.y,
            );
            drawAnnotation(context, op);
            context.restore();
        }
    };

    return {
        draw(target: HTMLCanvasElement, ops: readonly EditOp[], changing: number | null = null) {
            const played = markMaps(source, ops);
            if (!played) return;
            const { maps, whole: map, end } = played;
            // Never more detail on screen than the copy has, or than the save will.
            const density = Math.min(1, bitmap.width / source.width / mapScale(map));
            const width = Math.max(1, Math.round(end.width * density));
            const height = Math.max(1, Math.round(end.height * density));
            // The canvas's own scale, whole pixels as it is: the photo's and every mark's.
            const scale = { x: width / end.width, y: height / end.height };
            const background = (context: CanvasRenderingContext2D) => {
                context.clearRect(0, 0, width, height);
                context.save();
                context.imageSmoothingQuality = 'high';
                context.setTransform(
                    map.a * scale.x,
                    map.b * scale.y,
                    map.c * scale.x,
                    map.d * scale.y,
                    map.e * scale.x,
                    map.f * scale.y,
                );
                context.drawImage(bitmap, 0, 0, source.width, source.height);
                context.restore();
            };
            if (target.width !== width) target.width = width;
            if (target.height !== height) target.height = height;
            const context = target.getContext('2d')!;
            if (changing === null) {
                kept = null;
                background(context);
                paint(context, scale, ops, maps, 0, ops.length);
                return;
            }
            // Under the mark: the marks before it and every crop, turn, flip and resize, wherever it is.
            const under = ops.filter((_, index) => index < changing || !isMark(ops[index]));
            if (
                !kept ||
                kept.canvas.width !== width ||
                kept.canvas.height !== height ||
                kept.under.length !== under.length ||
                kept.under.some((op, index) => op !== under[index])
            ) {
                const canvas = document.createElement('canvas');
                canvas.width = width;
                canvas.height = height;
                const own = canvas.getContext('2d')!;
                background(own);
                paint(own, scale, ops, maps, 0, changing);
                kept = { canvas, under };
            }
            context.clearRect(0, 0, width, height);
            context.drawImage(kept.canvas, 0, 0);
            paint(context, scale, ops, maps, changing, ops.length);
        },
    };
}
export type ScreenPainter = ReturnType<typeof screenPainter>;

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
 * each cut edge moved inward to the next block line (never outward: nothing the person cropped away
 * comes back), an edge at the image's own edge left there. `offset`: where the image on screen sits
 * in the source, after the crops before this one. Null when the box can't be kept to the grid (an
 * offset off the grid, a box narrower than a block): the crop is then saved as drawn, re-encoded.
 * The editor shows the box this gives while it is dragged, so what is applied is what was shown.
 */
export function snapCrop(
    box: Rect,
    offset: { left: number; top: number },
    grid: JpegGrid,
    current: Size,
): Rect | null {
    const axis = (
        start: number,
        length: number,
        origin: number,
        cell: number,
        extent: number,
        whole: number,
    ) => {
        if (origin % cell !== 0) return null;
        const a0 = origin + start;
        const a1 = a0 + length;
        const s = Math.ceil(a0 / cell) * cell;
        // The image's own edge, where the box reaches it, is no cut: kept.
        const e = a1 >= whole && origin + extent === whole ? whole : Math.floor(a1 / cell) * cell;
        if (e <= s) return null;
        return [s - origin, e - s] as const;
    };
    const x = axis(box.left, box.width, offset.left, grid.width, current.width, grid.imageWidth);
    const y = axis(box.top, box.height, offset.top, grid.height, current.height, grid.imageHeight);
    if (!x || !y) return null;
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
