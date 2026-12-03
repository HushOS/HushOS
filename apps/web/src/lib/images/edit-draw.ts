import { mapped, overlaps, textReach, upright, type Area, type TextInk } from './edit-marks';
import {
    arrowWings,
    colourHex,
    colourRgb,
    HIGHLIGHT_ALPHA,
    LINE_HEIGHT,
    type Annotation,
    type Rect,
    type Size,
} from './edit-ops';

/*
 * Annotations drawn at full resolution for the save (docs/editing-design.md, section 2, "The
 * engine": "composites redaction boxes and a rasterised annotation layer"). Arrows, boxes and the
 * highlighter are drawn here in plain arithmetic, so every browser draws the same pixels and the
 * tests draw them in Node; text, which needs a font, is drawn by the worker's OffscreenCanvas.
 *
 * Drawn a tile at a time (TILE pixels square) and only where the mark is: a stroke across a 48 MP
 * photo is a few dozen small overlays, never one the size of the photo. A tile with nothing drawn on
 * it is skipped. Coverage is anti-aliased over a pixel's width; a stroke's own segments never add
 * up (a highlighter is one stroke at HIGHLIGHT_ALPHA, darker nowhere it crosses itself).
 */

export const TILE = 512;

/* Text couldn't be drawn here (no OffscreenCanvas, no 2D context): the save fails rather than drop it. */
export class TextUndrawable extends Error {
    constructor() {
        super('text');
    }
}

export type Overlay = {
    left: number;
    top: number;
    width: number;
    height: number;
    data: Uint8Array;
    /* Drawn in more than its one colour (an emoji in a text): the samples are the colours, in sRGB. */
    ownColours: boolean;
};

type Segment = { ax: number; ay: number; bx: number; by: number; radius: number };

function segments(annotation: Annotation): Segment[] {
    switch (annotation.op) {
        case 'arrow': {
            const radius = annotation.stroke / 2;
            const shaft = {
                ax: annotation.x1,
                ay: annotation.y1,
                bx: annotation.x2,
                by: annotation.y2,
                radius,
            };
            if (annotation.x1 === annotation.x2 && annotation.y1 === annotation.y2) return [shaft];
            return [
                shaft,
                ...arrowWings(annotation).map(([x, y]) => ({
                    ax: annotation.x2,
                    ay: annotation.y2,
                    bx: x,
                    by: y,
                    radius,
                })),
            ];
        }
        case 'highlight': {
            const radius = annotation.stroke / 2;
            const turn = upright(annotation);
            const points = annotation.points.map(([x, y]) => {
                const at = mapped(turn, x, y);
                return [at.x, at.y] as const;
            });
            if (points.length === 1)
                return [
                    {
                        ax: points[0]![0],
                        ay: points[0]![1],
                        bx: points[0]![0],
                        by: points[0]![1],
                        radius,
                    },
                ];
            const list: Segment[] = [];
            for (let i = 1; i < points.length; i++)
                list.push({
                    ax: points[i - 1]![0],
                    ay: points[i - 1]![1],
                    bx: points[i]![0],
                    by: points[i]![1],
                    radius,
                });
            return list;
        }
        default:
            return [];
    }
}

/* Where the corners of an upright area are once its mark is turned. */
const turnedCorners = (annotation: Annotation, { left, top, right, bottom }: Area) => {
    const turn = upright(annotation);
    return [
        mapped(turn, left, top),
        mapped(turn, right, top),
        mapped(turn, right, bottom),
        mapped(turn, left, bottom),
    ];
};

/*
 * The rectangle everything a box or a text draws is in, turned with it; null for a mark of strokes, and for
 * a text whose letters can't be measured, which may be anywhere.
 */
function reachOf(annotation: Annotation, textInk: TextInk) {
    if (annotation.op === 'text') {
        const reach = textReach(annotation, textInk(annotation));
        return reach && turnedCorners(annotation, reach);
    }
    if (annotation.op !== 'box') return null;
    const half = annotation.stroke / 2;
    return turnedCorners(annotation, {
        left: annotation.left - half,
        top: annotation.top - half,
        right: annotation.left + annotation.width + half,
        bottom: annotation.top + annotation.height + half,
    });
}

/* What an annotation covers of a `size` image, before clipping to it. */
export function annotationBounds(annotation: Annotation, size: Size, textInk: TextInk): Rect {
    const corners = reachOf(annotation, textInk);
    if (corners) {
        const [xs, ys] = [corners.map(({ x }) => x), corners.map(({ y }) => y)];
        const [left, top] = [Math.floor(Math.min(...xs)) - 1, Math.floor(Math.min(...ys)) - 1];
        return {
            left,
            top,
            width: Math.ceil(Math.max(...xs)) + 1 - left,
            height: Math.ceil(Math.max(...ys)) + 1 - top,
        };
    }
    if (annotation.op === 'text') return { left: 0, top: 0, ...size };
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const s of segments(annotation)) {
        left = Math.min(left, s.ax - s.radius, s.bx - s.radius);
        top = Math.min(top, s.ay - s.radius, s.by - s.radius);
        right = Math.max(right, s.ax + s.radius, s.bx + s.radius);
        bottom = Math.max(bottom, s.ay + s.radius, s.by + s.radius);
    }
    return {
        left: Math.floor(left) - 1,
        top: Math.floor(top) - 1,
        width: Math.ceil(right - left) + 3,
        height: Math.ceil(bottom - top) + 3,
    };
}

function clip(rect: Rect, size: Size): Rect | null {
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(size.width, rect.left + rect.width);
    const bottom = Math.min(size.height, rect.top + rect.height);
    return right > left && bottom > top
        ? { left, top, width: right - left, height: bottom - top }
        : null;
}

/*
 * The x-range (pixel centres) where a capsule (a segment with round ends, `reach` around it) meets
 * the row whose centres lie at `cy`; null where it doesn't.
 */
function span(s: Segment, cy: number, reach: number): [number, number] | null {
    let low = Infinity;
    let high = -Infinity;
    for (const [px, py] of [
        [s.ax, s.ay],
        [s.bx, s.by],
    ] as const) {
        const dy = cy - py;
        if (Math.abs(dy) <= reach) {
            const dx = Math.sqrt(reach * reach - dy * dy);
            low = Math.min(low, px - dx);
            high = Math.max(high, px + dx);
        }
    }
    const vx = s.bx - s.ax;
    const vy = s.by - s.ay;
    const length = Math.hypot(vx, vy);
    if (length > 0) {
        const ux = vx / length;
        const uy = vy / length;
        // Along the segment (t in 0..length) and across it (|n| <= reach), both linear in x.
        const limit = (
            coefficient: number,
            constant: number,
            min: number,
            max: number,
        ): [number, number] | null => {
            if (Math.abs(coefficient) < 1e-12)
                return constant >= min && constant <= max ? [-Infinity, Infinity] : null;
            const a = (min - constant) / coefficient;
            const b = (max - constant) / coefficient;
            return [Math.min(a, b), Math.max(a, b)];
        };
        const along = limit(ux, (cy - s.ay) * uy - s.ax * ux, 0, length);
        const across = limit(-uy, (cy - s.ay) * ux + s.ax * uy, -reach, reach);
        if (along && across) {
            const a = Math.max(along[0], across[0]);
            const b = Math.min(along[1], across[1]);
            if (a <= b) {
                low = Math.min(low, a);
                high = Math.max(high, b);
            }
        }
    }
    return low <= high ? [low, high] : null;
}

function distance(s: Segment, x: number, y: number) {
    const vx = s.bx - s.ax;
    const vy = s.by - s.ay;
    const lengthSquared = vx * vx + vy * vy;
    const t = lengthSquared
        ? Math.max(0, Math.min(1, ((x - s.ax) * vx + (y - s.ay) * vy) / lengthSquared))
        : 0;
    const dx = x - (s.ax + t * vx);
    const dy = y - (s.ay + t * vy);
    return Math.sqrt(dx * dx + dy * dy);
}

/* How much of the pixel [x, x+1) the interval [a, b) covers. */
const overlap = (x: number, a: number, b: number) =>
    Math.max(0, Math.min(x + 1, b) - Math.max(x, a));

/*
 * A turned box's coverage of one tile: how far each pixel's centre is inside the outer rectangle and the
 * hole, in the box's own upright pixels, over a pixel's width.
 */
function coverTilted(box: Extract<Annotation, { op: 'box' }>, tile: Rect): Float32Array | null {
    const cover = new Float32Array(tile.width * tile.height);
    const { a, b, c, d } = upright(box);
    const [cx, cy] = [box.left + box.width / 2, box.top + box.height / 2];
    const [wide, tall] = [box.width / 2, box.height / 2];
    const half = box.stroke / 2;
    const edge = (value: number) => Math.min(1, Math.max(0, value + 0.5));
    let any = false;
    for (let row = 0; row < tile.height; row++)
        for (let col = 0; col < tile.width; col++) {
            const [x, y] = [tile.left + col + 0.5 - cx, tile.top + row + 0.5 - cy];
            // A turn's way back is the same numbers across the diagonal.
            const [u, v] = [Math.abs(a * x + b * y), Math.abs(c * x + d * y)];
            const outer = Math.min(edge(wide + half - u), edge(tall + half - v));
            if (!outer) continue;
            const hole =
                wide > half && tall > half
                    ? Math.min(edge(wide - half - u), edge(tall - half - v))
                    : 0;
            if (outer > hole) {
                cover[row * tile.width + col] = outer - hole;
                any = true;
            }
        }
    return any ? cover : null;
}

/* Coverage (0 to 1) of one tile, or null when nothing of the mark falls in it. */
function coverTile(annotation: Annotation, tile: Rect): Float32Array | null {
    const cover = new Float32Array(tile.width * tile.height);
    let any = false;
    if (annotation.op === 'box' && annotation.angle) return coverTilted(annotation, tile);
    if (annotation.op === 'box') {
        const half = annotation.stroke / 2;
        const outer = {
            x0: annotation.left - half,
            y0: annotation.top - half,
            x1: annotation.left + annotation.width + half,
            y1: annotation.top + annotation.height + half,
        };
        const inner = {
            x0: annotation.left + half,
            y0: annotation.top + half,
            x1: annotation.left + annotation.width - half,
            y1: annotation.top + annotation.height - half,
        };
        const hollow = inner.x1 > inner.x0 && inner.y1 > inner.y0;
        for (let row = 0; row < tile.height; row++) {
            const y = tile.top + row;
            const oy = overlap(y, outer.y0, outer.y1);
            if (!oy) continue;
            const iy = hollow ? overlap(y, inner.y0, inner.y1) : 0;
            const from = Math.max(0, Math.floor(outer.x0) - tile.left);
            const to = Math.min(tile.width, Math.ceil(outer.x1) - tile.left);
            for (let col = from; col < to; col++) {
                const x = tile.left + col;
                // Wholly inside the hole: skip to its far side.
                if (iy === 1 && x >= Math.ceil(inner.x0) && x + 1 <= Math.floor(inner.x1)) {
                    col = Math.floor(inner.x1) - tile.left - 1;
                    continue;
                }
                const value =
                    overlap(x, outer.x0, outer.x1) * oy -
                    (hollow ? overlap(x, inner.x0, inner.x1) * iy : 0);
                if (value > 0) {
                    cover[row * tile.width + col] = Math.min(1, value);
                    any = true;
                }
            }
        }
        return any ? cover : null;
    }
    for (const s of segments(annotation)) {
        const reach = s.radius + 0.5;
        const top = Math.max(tile.top, Math.floor(Math.min(s.ay, s.by) - reach));
        const bottom = Math.min(
            tile.top + tile.height,
            Math.ceil(Math.max(s.ay, s.by) + reach) + 1,
        );
        for (let y = top; y < bottom; y++) {
            const range = span(s, y + 0.5, reach);
            if (!range) continue;
            const from = Math.max(tile.left, Math.floor(range[0] - 0.5));
            const to = Math.min(tile.left + tile.width, Math.ceil(range[1] + 0.5));
            for (let x = from; x < to; x++) {
                const value = Math.min(
                    1,
                    Math.max(0, s.radius + 0.5 - distance(s, x + 0.5, y + 0.5)),
                );
                if (!value) continue;
                const at = (y - tile.top) * tile.width + (x - tile.left);
                if (value > cover[at]!) cover[at] = value;
                any = true;
            }
        }
    }
    return any ? cover : null;
}

/*
 * An annotation's overlays on a `size` image: unpremultiplied RGBA tiles, each with its place, only
 * where something is drawn. Text goes to `text` (the worker's OffscreenCanvas); a text it can't draw, or
 * any without one, is refused: text is never left out of a save that showed it.
 */
export function* annotationOverlays(
    annotation: Annotation,
    size: Size,
    text?: TextDrawing,
): Generator<Overlay> {
    if (annotation.op === 'text' && !text) throw new TextUndrawable();
    const textInk: TextInk = (op) => text?.ink(op) ?? null;
    const bounds = clip(annotationBounds(annotation, size, textInk), size);
    if (!bounds) return;
    const [r, g, b] = colourRgb(annotation.colour);
    const alpha = annotation.op === 'highlight' ? HIGHLIGHT_ALPHA : 1;
    const reach = reachOf(annotation, textInk);
    for (let top = bounds.top; top < bounds.top + bounds.height; top += TILE)
        for (let left = bounds.left; left < bounds.left + bounds.width; left += TILE) {
            const tile = {
                left,
                top,
                width: Math.min(TILE, bounds.left + bounds.width - left),
                height: Math.min(TILE, bounds.top + bounds.height - top),
            };
            // A turned mark's tiles lie along it, not over all it spans.
            if (reach && !overlaps(reach, corners(tile))) continue;
            if (annotation.op === 'text') {
                const data = text?.draw(annotation, tile) ?? null;
                if (!data) throw new TextUndrawable();
                if (hasInk(data)) yield { ...tile, data, ownColours: hasOwnColours(data, r, g, b) };
                continue;
            }
            const cover = coverTile(annotation, tile);
            if (!cover) continue;
            const data = new Uint8Array(tile.width * tile.height * 4);
            for (let i = 0; i < cover.length; i++) {
                const a = cover[i]!;
                if (!a) continue;
                data[i * 4] = r;
                data[i * 4 + 1] = g;
                data[i * 4 + 2] = b;
                data[i * 4 + 3] = Math.round(a * alpha * 255);
            }
            yield { ...tile, data, ownColours: false };
        }
}

const corners = ({ left, top, width, height }: Rect) => [
    { x: left, y: top },
    { x: left + width, y: top },
    { x: left + width, y: top + height },
    { x: left, y: top + height },
];

function hasInk(data: Uint8Array) {
    for (let i = 3; i < data.length; i += 4) if (data[i]) return true;
    return false;
}

/*
 * Whether letters were drawn in colours of their own (an emoji): any pixel mostly covered that isn't the
 * text's colour. A faint edge's own samples are too few steps to say.
 */
function hasOwnColours(data: Uint8Array, r: number, g: number, b: number) {
    for (let i = 0; i < data.length; i += 4)
        if (
            data[i + 3]! >= 128 &&
            (Math.abs(data[i]! - r) > 8 ||
                Math.abs(data[i + 1]! - g) > 8 ||
                Math.abs(data[i + 2]! - b) > 8)
        )
            return true;
    return false;
}

/* The worker's text: where a text's letters are, from its corner, and its pixels in one tile; null where there is no canvas. */
export type TextDrawing = {
    ink: TextInk;
    draw(annotation: Extract<Annotation, { op: 'text' }>, tile: Rect): Uint8Array | null;
};

/* Where a text's letters are as `context` draws them, colour glyphs and letters that run left included. */
export function measuredInk(
    context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
    op: Extract<Annotation, { op: 'text' }>,
): Area {
    context.font = textFont(op.size);
    context.textBaseline = 'top';
    context.textAlign = 'left';
    context.direction = 'ltr';
    const ink = { left: 0, top: 0, right: 0, bottom: 0 };
    op.text.split('\n').forEach((line, index) => {
        if (!line) return;
        const box = context.measureText(line);
        const top = index * op.size * LINE_HEIGHT;
        ink.left = Math.min(ink.left, -box.actualBoundingBoxLeft);
        ink.top = Math.min(ink.top, top - box.actualBoundingBoxAscent);
        ink.right = Math.max(ink.right, box.width, box.actualBoundingBoxRight);
        ink.bottom = Math.max(ink.bottom, top + box.actualBoundingBoxDescent);
    });
    return ink;
}

/* The font text is drawn in, on screen and in the save: the system's bold sans-serif. */
export const textFont = (size: number) =>
    `bold ${size}px system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif`;

/*
 * A text drawn on a 2D context whose units are the image's pixels, on screen and in the save: its lines
 * one below another, turned and mirrored about its corner.
 */
export function drawText(
    context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D,
    op: Extract<Annotation, { op: 'text' }>,
) {
    context.save();
    const { a, b, c, d, e, f } = upright(op);
    context.transform(a, b, c, d, e, f);
    context.font = textFont(op.size);
    context.textBaseline = 'top';
    context.textAlign = 'left';
    context.direction = 'ltr';
    context.fillStyle = colourHex(op.colour);
    op.text.split('\n').forEach((line, index) => {
        if (line) context.fillText(line, op.x, op.y + index * op.size * LINE_HEIGHT);
    });
    context.restore();
}

/* Text drawn into one tile on a 2D context (the worker's OffscreenCanvas). */
export function drawTextTile(
    context: OffscreenCanvasRenderingContext2D,
    annotation: Extract<Annotation, { op: 'text' }>,
    tile: Rect,
) {
    context.clearRect(0, 0, tile.width, tile.height);
    context.save();
    context.translate(-tile.left, -tile.top);
    drawText(context, annotation);
    context.restore();
    return new Uint8Array(context.getImageData(0, 0, tile.width, tile.height).data.buffer);
}
