/*
 * The image editor's rules (docs/editing-design.md, section 2, "Images"; editing milestone 3): the
 * operations an edit records, the size they leave, and what a save is called. Pure, so it is
 * tested without a browser; the core holds the same rules for the phones
 * (crates/hushos-core/src/tools/image_edit.rs), and e2e/fixtures/images/edit/edit.json, worked out
 * by its make.py with Pillow, holds both twins to one table.
 *
 * An operation acts on the image as the operations before it left it: its coordinates are pixels of
 * that image at full resolution, upright (the source's EXIF orientation applied first). Crops and
 * redactions lie inside it; annotations may run past an edge and are clipped where they are drawn.
 */

export const EDIT_MAX_OPERATIONS = 1_000;
export const EDIT_MAX_POINTS = 10_000;
export const EDIT_MAX_TEXT = 500;
/* A stroke's width and a text's size, in pixels of the image they are drawn on. */
export const EDIT_MAX_STROKE = 2_048;
export const EDIT_MAX_TEXT_SIZE = 4_096;
/* A highlighter's opacity over what is under it (one stroke never doubles over itself). */
export const HIGHLIGHT_ALPHA = 0.4;

export type EditColour = 'red' | 'yellow' | 'blue' | 'black' | 'white';
export const EDIT_COLOURS: readonly EditColour[] = ['red', 'yellow', 'blue', 'black', 'white'];
export const EDIT_RGB: Record<EditColour, readonly [number, number, number]> = {
    red: [229, 57, 53],
    yellow: [255, 214, 10],
    blue: [0, 113, 227],
    black: [0, 0, 0],
    white: [255, 255, 255],
};

export type Rect = { left: number; top: number; width: number; height: number };

export type Annotation =
    /* A line with an open head at (x2, y2): two wings of its stroke, arrowHead() long at 28 degrees. */
    | {
          op: 'arrow';
          x1: number;
          y1: number;
          x2: number;
          y2: number;
          colour: EditColour;
          stroke: number;
      }
    /* A rectangle's outline, its stroke centred on the rectangle's edges. */
    | (Rect & { op: 'box'; colour: EditColour; stroke: number })
    /* A line through the points, round caps and joins, at HIGHLIGHT_ALPHA over the image. */
    | { op: 'highlight'; points: [number, number][]; colour: EditColour; stroke: number }
    /* Text whose em box's top-left is (x, y), `size` pixels tall, bold sans-serif. */
    | { op: 'text'; x: number; y: number; text: string; colour: EditColour; size: number };

export type EditOp =
    | (Rect & { op: 'crop' })
    /* Clockwise quarter turns. */
    | { op: 'rotate'; turns: 1 | 2 | 3 }
    | { op: 'flip'; direction: 'horizontal' | 'vertical' }
    /* To exactly this size, never larger on either side. */
    | { op: 'resize'; width: number; height: number }
    /* A solid box over everything under it: nothing of it survives. */
    | (Rect & { op: 'redact'; colour: 'black' | 'white' })
    | Annotation;

export type Size = { width: number; height: number };

const whole = (value: unknown, min = 0): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

function inside(rect: Rect, size: Size) {
    return (
        whole(rect.left) &&
        whole(rect.top) &&
        whole(rect.width, 1) &&
        whole(rect.height, 1) &&
        rect.left + rect.width <= size.width &&
        rect.top + rect.height <= size.height
    );
}

const strokeFits = (stroke: unknown) => whole(stroke, 1) && stroke <= EDIT_MAX_STROKE;
const colourOf = (colour: unknown): colour is EditColour =>
    typeof colour === 'string' && colour in EDIT_RGB;
const place = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value);

/*
 * The size `ops` leave an upright `width` by `height` image at, or null when the list is refused: a
 * crop or a redaction not inside the image as it is then, an empty one, a resize that would enlarge
 * either side, a turn that isn't one to three quarters, an annotation with no stroke, no text or no
 * points, or past the bounds above. Nothing is saved from a list it refuses. Checked here as plain
 * data too, so a list from anywhere (the worker gets it as a message) is held to it.
 */
export function editSize(width: number, height: number, ops: readonly EditOp[]): Size | null {
    if (!whole(width, 1) || !whole(height, 1) || !Array.isArray(ops)) return null;
    if (ops.length > EDIT_MAX_OPERATIONS) return null;
    let size: Size = { width, height };
    for (const op of ops) {
        switch (op?.op) {
            case 'crop':
                if (!inside(op, size)) return null;
                size = { width: op.width, height: op.height };
                break;
            case 'rotate':
                if (op.turns !== 1 && op.turns !== 2 && op.turns !== 3) return null;
                if (op.turns % 2 === 1) size = { width: size.height, height: size.width };
                break;
            case 'flip':
                if (op.direction !== 'horizontal' && op.direction !== 'vertical') return null;
                break;
            case 'resize':
                if (!whole(op.width, 1) || !whole(op.height, 1)) return null;
                if (op.width > size.width || op.height > size.height) return null;
                size = { width: op.width, height: op.height };
                break;
            case 'redact':
                if (!inside(op, size) || (op.colour !== 'black' && op.colour !== 'white'))
                    return null;
                break;
            case 'arrow':
                if (!strokeFits(op.stroke) || !colourOf(op.colour)) return null;
                if (![op.x1, op.y1, op.x2, op.y2].every(place)) return null;
                break;
            case 'box':
                if (!strokeFits(op.stroke) || !colourOf(op.colour)) return null;
                if (
                    !place(op.left) ||
                    !place(op.top) ||
                    !whole(op.width, 1) ||
                    !whole(op.height, 1)
                )
                    return null;
                break;
            case 'highlight':
                if (!strokeFits(op.stroke) || !colourOf(op.colour)) return null;
                if (!Array.isArray(op.points) || op.points.length === 0) return null;
                if (op.points.length > EDIT_MAX_POINTS) return null;
                if (
                    !op.points.every((p: unknown) => Array.isArray(p) && place(p[0]) && place(p[1]))
                )
                    return null;
                break;
            case 'text': {
                if (!colourOf(op.colour) || !place(op.x) || !place(op.y)) return null;
                if (typeof op.text !== 'string') return null;
                // Counted in characters, as the core counts them, not UTF-16 units.
                const characters = characterCount(op.text);
                if (characters === 0 || characters > EDIT_MAX_TEXT) return null;
                if (!whole(op.size, 1) || op.size > EDIT_MAX_TEXT_SIZE) return null;
                break;
            }
            default:
                return null;
        }
    }
    return size;
}

/* A text's length in characters (code points), as the core counts it: an emoji is one. */
export function characterCount(text: string) {
    let count = 0;
    for (const _ of text) count++;
    return count;
}

/*
 * Whether `op` may be recorded after `list` on an image now `size`: the operation itself valid there,
 * and the list still under EDIT_MAX_OPERATIONS. Held while recording, so the screen never shows an
 * edit no save would take.
 */
export function canRecord(list: readonly EditOp[], op: EditOp, size: Size) {
    return list.length < EDIT_MAX_OPERATIONS && editSize(size.width, size.height, [op]) !== null;
}

/* Whether the edit holds a redaction: it then saves beside its source by default. */
export function editRedacts(ops: readonly EditOp[]) {
    return ops.some((op) => op.op === 'redact');
}

/* Why an edited image is saved beside its source rather than as a new version of it. */
export type EditedMark = 'none' | 'redacted' | 'no-location';

/*
 * What a save of an edited image is called when it is a new file beside its source: a HEIC always
 * becomes a JPEG ("IMG_0001.jpg"); a redacted image is "<name> (redacted).<ext>" and a shared one
 * saved without its location "<name> (no location).<ext>" (a HEIC's, ".jpg"). Null for anything
 * else: a new version of the same file. The save path takes the next free name in the folder.
 */
export function editedName(source: string, heic: boolean, mark: EditedMark): string | null {
    if (!heic && mark === 'none') return null;
    const dot = source.lastIndexOf('.');
    const base = (dot > 0 ? source.slice(0, dot) : source).trim() || 'Image';
    const extension = heic ? 'jpg' : dot > 0 ? source.slice(dot + 1) : null;
    const marked =
        mark === 'redacted' ? ' (redacted)' : mark === 'no-location' ? ' (no location)' : '';
    return extension === null ? `${base}${marked}` : `${base}${marked}.${extension}`;
}

/* An arrow's wings: each this long, at 28 degrees either side of the shaft, pointing back. */
export const ARROW_ANGLE = (28 * Math.PI) / 180;
export const arrowHead = (stroke: number) => Math.max(12, 4 * stroke);

/* The two wing ends of an arrow ending at (x2, y2), coming from (x1, y1). */
export function arrowWings(a: { x1: number; y1: number; x2: number; y2: number; stroke: number }) {
    const angle = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
    const length = arrowHead(a.stroke);
    return [angle + Math.PI - ARROW_ANGLE, angle + Math.PI + ARROW_ANGLE].map(
        (wing) => [a.x2 + Math.cos(wing) * length, a.y2 + Math.sin(wing) * length] as const,
    );
}

/*
 * Default sizes at full resolution, from the image's shorter side when a tool is picked, so a mark
 * looks the same on a 1 MP screenshot and a 48 MP photo.
 */
export function defaultStroke(tool: 'arrow' | 'box' | 'highlight', size: Size) {
    const short = Math.min(size.width, size.height);
    return tool === 'highlight'
        ? Math.min(EDIT_MAX_STROKE, Math.max(8, Math.round(short / 30)))
        : Math.min(EDIT_MAX_STROKE, Math.max(2, Math.round(short / 150)));
}

export function defaultTextSize(size: Size) {
    return Math.min(
        EDIT_MAX_TEXT_SIZE,
        Math.max(16, Math.round(Math.min(size.width, size.height) / 18)),
    );
}

/*
 * Where a point of the image before `op` is after it, for the editor's screen (a crop, a turn, a
 * flip or a resize); continuous coordinates, so a pixel's centre maps to a pixel's centre.
 */
export function movePoint(x: number, y: number, op: EditOp, before: Size): [number, number] {
    switch (op.op) {
        case 'crop':
            return [x - op.left, y - op.top];
        case 'flip':
            return op.direction === 'horizontal' ? [before.width - x, y] : [x, before.height - y];
        case 'rotate': {
            let [px, py, w, h] = [x, y, before.width, before.height];
            for (let turn = 0; turn < op.turns; turn++) [px, py, w, h] = [h - py, px, h, w];
            return [px, py];
        }
        case 'resize':
            return [(x * op.width) / before.width, (y * op.height) / before.height];
        default:
            return [x, y];
    }
}
