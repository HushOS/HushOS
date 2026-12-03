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
export const EDIT_MAX_LINES = 50;
/* From one line of a text to the next, in its sizes, whatever the font's own spacing. */
export const LINE_HEIGHT = 1.2;
/* A whole turn in the unit angles are kept in, tenths of a degree: 0 to 3,599, clockwise. */
export const EDIT_TURN = 3_600;
/* A stroke's width and a text's size, in pixels of the image they are drawn on. */
export const EDIT_MAX_STROKE = 2_048;
export const EDIT_MAX_TEXT_SIZE = 4_096;
/* A highlighter's opacity over what is under it (one stroke never doubles over itself). */
export const HIGHLIGHT_ALPHA = 0.4;

/*
 * A colour: sRGB red, green and blue in 24 bits, 0xRRGGBB. Always opaque (a highlighter's opacity is
 * drawn, never part of its colour), a redaction's most of all: anything past 24 bits is refused.
 */
export const EDIT_MAX_COLOUR = 0xffffff;
/* The colours offered as swatches, in order; any other comes from the colour picker. */
export const EDIT_PRESETS: readonly { name: string; colour: number }[] = [
    { name: 'Red', colour: 0xe53935 },
    { name: 'Yellow', colour: 0xffd60a },
    { name: 'Blue', colour: 0x0071e3 },
    { name: 'Black', colour: 0x000000 },
    { name: 'White', colour: 0xffffff },
];
export const colourRgb = (colour: number): [number, number, number] => [
    (colour >> 16) & 255,
    (colour >> 8) & 255,
    colour & 255,
];
/* As the colour picker and CSS write it: "#7c5cbf". */
export const colourHex = (colour: number) => `#${colour.toString(16).padStart(6, '0')}`;
export const hexColour = (hex: string) => Number.parseInt(hex.slice(1), 16);

export type Rect = { left: number; top: number; width: number; height: number };

export type Annotation =
    /*
     * A line with an open head at (x2, y2): two wings of its stroke, arrowHead() long at 28 degrees. It
     * is turned by its ends.
     */
    | {
          op: 'arrow';
          x1: number;
          y1: number;
          x2: number;
          y2: number;
          colour: number;
          stroke: number;
      }
    /*
     * A rectangle's outline, its stroke centred on the rectangle's edges, then turned by `angle`
     * (tenths of a degree, clockwise) about the rectangle's centre.
     */
    | (Rect & { op: 'box'; colour: number; stroke: number; angle: number })
    /*
     * A line through the points, round caps and joins, at HIGHLIGHT_ALPHA over the image, turned by
     * `angle` about the middle of the rectangle its points span.
     */
    | {
          op: 'highlight';
          points: [number, number][];
          colour: number;
          stroke: number;
          angle: number;
      }
    /*
     * Text whose first em box's top-left is (x, y), `size` pixels tall, bold sans-serif; its lines (split
     * at LF) start below one another, LINE_HEIGHT of `size` apart. Turned by `angle` about (x, y);
     * `mirrored` (about the same point, before the turn) is what a flip recorded over it made of it, once
     * it is brought in front of that flip.
     */
    | {
          op: 'text';
          x: number;
          y: number;
          text: string;
          colour: number;
          size: number;
          angle: number;
          mirrored: boolean;
      };

export type EditOp =
    | (Rect & { op: 'crop' })
    /* Clockwise quarter turns. */
    | { op: 'rotate'; turns: 1 | 2 | 3 }
    | { op: 'flip'; direction: 'horizontal' | 'vertical' }
    /* To exactly this size, never larger on either side. */
    | { op: 'resize'; width: number; height: number }
    /* A solid box over everything under it: nothing of it survives. */
    | (Rect & { op: 'redact'; colour: number })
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
const colourFits = (colour: unknown) => whole(colour) && colour <= EDIT_MAX_COLOUR;
const angleFits = (angle: unknown) => whole(angle) && angle < EDIT_TURN;
const place = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value);

/*
 * The size `ops` leave an upright `width` by `height` image at, or null when the list is refused: a
 * crop or a redaction not inside the image as it is then, an empty one, a resize that would enlarge
 * either side, a turn that isn't one to three quarters, an annotation with no stroke, no text or no
 * points, a colour past 24 bits, an angle of a whole turn or more, a text with a control character but
 * LF, or past the bounds above. Nothing is saved from a list it refuses. Checked here as plain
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
                if (!inside(op, size) || !colourFits(op.colour)) return null;
                break;
            case 'arrow':
                if (!strokeFits(op.stroke) || !colourFits(op.colour)) return null;
                if (![op.x1, op.y1, op.x2, op.y2].every(place)) return null;
                break;
            case 'box':
                if (!strokeFits(op.stroke) || !colourFits(op.colour)) return null;
                if (!angleFits(op.angle)) return null;
                if (
                    !place(op.left) ||
                    !place(op.top) ||
                    !whole(op.width, 1) ||
                    !whole(op.height, 1)
                )
                    return null;
                break;
            case 'highlight':
                if (!strokeFits(op.stroke) || !colourFits(op.colour)) return null;
                if (!angleFits(op.angle)) return null;
                if (!Array.isArray(op.points) || op.points.length === 0) return null;
                if (op.points.length > EDIT_MAX_POINTS) return null;
                if (
                    !op.points.every((p: unknown) => Array.isArray(p) && place(p[0]) && place(p[1]))
                )
                    return null;
                break;
            case 'text': {
                if (!colourFits(op.colour) || !place(op.x) || !place(op.y)) return null;
                if (!angleFits(op.angle) || typeof op.mirrored !== 'boolean') return null;
                if (typeof op.text !== 'string' || !textFits(op.text)) return null;
                if (!whole(op.size, 1) || op.size > EDIT_MAX_TEXT_SIZE) return null;
                break;
            }
            default:
                return null;
        }
    }
    return size;
}

const isControl = (code: number) => code < 0x20 || (code >= 0x7f && code <= 0x9f);

/*
 * At most EDIT_MAX_TEXT characters in EDIT_MAX_LINES lines, at least one of them, and no control
 * character but the line feed between its lines.
 */
function textFits(text: string) {
    let characters = 0;
    let lines = 1;
    for (const character of text) {
        characters++;
        if (character === '\n') lines++;
        else if (isControl(character.codePointAt(0)!)) return false;
    }
    return characters > 0 && characters <= EDIT_MAX_TEXT && lines <= EDIT_MAX_LINES;
}

/*
 * What a text holds once a field that held `before` holds `typed`: what was put in, wherever that is, as a
 * text holds it, and what is round it as it was. Every kind of line break is one LF, a tab a space, other
 * control characters gone. EDIT_MAX_TEXT characters are the most, and EDIT_MAX_LINES lines: of what is put
 * in, only as much as there is room for is taken (a break with no line left for it is a space), and the rest
 * never looked at. Nothing is trimmed: a text that is blank is kept by nobody.
 */
export function heldText(before: string, typed: string) {
    const shortest = Math.min(before.length, typed.length);
    let start = 0;
    while (start < shortest && before[start] === typed[start]) start++;
    // Never half of a character: two emoji begin with the same unit.
    if (isHigh(before, start - 1)) start--;
    let end = 0;
    while (end < shortest - start && before.at(-1 - end) === typed.at(-1 - end)) end++;
    if (end > 0 && isLow(before, before.length - end)) end--;
    const [head, tail] = [before.slice(0, start), before.slice(before.length - end)];

    const around = head + tail;
    let room = EDIT_MAX_TEXT - characterCount(around);
    let lines = EDIT_MAX_LINES - around.split('\n').length;
    let out = head;
    let afterReturn = false;
    for (const character of characters(typed, start, typed.length - end)) {
        if (room <= 0) break;
        const code = character.codePointAt(0)!;
        const secondHalf = afterReturn && code === 0x0a;
        afterReturn = code === 0x0d;
        if (secondHalf) continue;
        if (BREAKS.has(code)) out += lines-- > 0 ? '\n' : ' ';
        else if (code === 0x09) out += ' ';
        else if (isControl(code)) continue;
        else out += character;
        room--;
    }
    return out + tail;
}
const isHigh = (text: string, at: number) => (text.charCodeAt(at) & 0xfc00) === 0xd800;
const isLow = (text: string, at: number) => (text.charCodeAt(at) & 0xfc00) === 0xdc00;
/* The characters of a part of `text`, one at a time: a paste may be megabytes, of which 500 are kept. */
function* characters(text: string, from: number, to: number) {
    for (let at = from; at < to;) {
        const character = String.fromCodePoint(text.codePointAt(at)!);
        yield character;
        at += character.length;
    }
}
/* LF, VT, FF, CR, NEL, and the line and paragraph separators. */
const BREAKS = new Set([0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x2028, 0x2029]);

/* How tall a text is: each line its size, a line's step apart. */
export const textHeight = (text: string, size: number) =>
    size * (1 + (text.split('\n').length - 1) * LINE_HEIGHT);

/* A text's length in characters (code points), as the core counts it: an emoji is one. */
export function characterCount(text: string) {
    let count = 0;
    for (const _ of text) count++;
    return count;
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
export const arrowHead = (stroke: number) => 4 * stroke;

/* The two wing ends of an arrow ending at (x2, y2), coming from (x1, y1). */
export function arrowWings(a: { x1: number; y1: number; x2: number; y2: number; stroke: number }) {
    const angle = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
    const length = arrowHead(a.stroke);
    return [angle + Math.PI - ARROW_ANGLE, angle + Math.PI + ARROW_ANGLE].map(
        (wing) => [a.x2 + Math.cos(wing) * length, a.y2 + Math.sin(wing) * length] as const,
    );
}
