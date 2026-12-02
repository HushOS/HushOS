import {
    arrowHead,
    arrowWings,
    EDIT_MAX_STROKE,
    EDIT_MAX_TEXT_SIZE,
    EDIT_PRESETS,
    colourHex,
    editSize,
    EDIT_TURN,
    textHeight,
    type Annotation,
    type EditOp,
    type Rect,
    type Size,
} from './edit-ops';

/*
 * The image editor's marks as objects (docs/editing-design.md, "As built: marks that stay objects"):
 * where a recorded arrow, box, highlight, text or redaction is on the picture as it is now, which one
 * is under the pointer, what a drag makes of it, and whether a save hides something the last save
 * showed. Pure, and the twin of the core's image_marks.rs: both are held to
 * e2e/fixtures/images/edit/marks.json, stated by its marks.py.
 *
 * A mark stays at its own place in the list: its coordinates are pixels of the image as the operations
 * before it left it, and the crops, turns, flips and resizes after it carry it to the picture on
 * screen. So everything here takes the source's size, the list and the mark's index, works in the
 * finished picture's full-resolution pixels (continuous: a pixel's centre is at half), and answers with
 * an operation to put back at the same index. A box, a highlight and a text may be turned: their outline,
 * handles and what is inside them are then worked out in their own upright pixels (`upright` carries
 * those to the image).
 */

/* What can be picked and changed: a mark drawn on the picture, or a redaction. */
export type Mark = Annotation | Extract<EditOp, { op: 'redact' }>;
export type Spot = { x: number; y: number };

/*
 * How one image's pixels lie on another, in CSS's order: x' = a x + c y + e, y' = b x + d y + f. Turns,
 * flips and scales, never a shear.
 */
export type MarkMap = { a: number; b: number; c: number; d: number; e: number; f: number };

/*
 * What of a mark a drag holds: all of it, an arrow's end, the handle that turns it, or an edge or corner,
 * named in the mark's own upright pixels (turned, its north-west corner is elsewhere on screen).
 */
export type MarkHandle =
    | 'move'
    | 'start'
    | 'end'
    | 'rotate'
    | 'north-west'
    | 'north'
    | 'north-east'
    | 'east'
    | 'south-east'
    | 'south'
    | 'south-west'
    | 'west';

export type MarkShape = {
    /* Four corners, or an arrow's two ends. */
    outline: Spot[];
    handles: (Spot & { handle: MarkHandle })[];
};
export type MarkGrab = { index: number; handle: MarkHandle };
/*
 * How near is near, in the finished picture's pixels: a press may miss a stroke by `slop` and a handle by
 * `reach`; the handle that turns a mark stands `arm` outside it.
 */
export type MarkReach = { slop: number; reach: number; arm: number };
/* Past the next mark above or below it, or past them all. */
export type MarkOrder = 'forward' | 'backward' | 'front' | 'back';
/* The widest line of a text in its own pixels, as this client's font draws it; asked for texts alone. */
export type TextWidth = (op: Extract<EditOp, { op: 'text' }>) => number;

const NO_TEXT: TextWidth = () => 0;
const NONE: MarkMap = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const round = (value: number) => Math.floor(value + 0.5) + 0;
const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

export const isMark = (op: EditOp | undefined): op is Mark =>
    op !== undefined && !isGeometry(op) && op.op !== undefined;
const isGeometry = (op: EditOp) =>
    op.op === 'crop' || op.op === 'rotate' || op.op === 'flip' || op.op === 'resize';

export const mapped = (map: MarkMap, x: number, y: number): Spot => ({
    x: map.a * x + map.c * y + map.e,
    y: map.b * x + map.d * y + map.f,
});

/* A direction carried: no place, only a way. */
const way = (map: MarkMap, x: number, y: number): Spot => ({
    x: map.a * x + map.c * y,
    y: map.b * x + map.d * y,
});

const mirrors = (map: MarkMap) => map.a * map.d - map.b * map.c < 0;

/* The cosine and sine of tenths of a degree, quarter turns exactly. */
function cosSin(angle: number) {
    if (angle === 0) return [1, 0] as const;
    if (angle === 900) return [0, 1] as const;
    if (angle === 1_800) return [-1, 0] as const;
    if (angle === 2_700) return [0, -1] as const;
    const radians = (angle / 10) * (Math.PI / 180);
    return [Math.cos(radians), Math.sin(radians)] as const;
}

/* Turned by tenths of a degree about (x, y), and first mirrored there left for right. */
function turnedAbout(x: number, y: number, angle: number, mirrored: boolean): MarkMap {
    const [cos, sin] = cosSin(angle);
    const side = mirrored ? -1 : 1;
    const [a, b, c, d] = [cos * side, sin * side, -sin, cos];
    return { a, b, c, d, e: x - (a * x + c * y), f: y - (b * x + d * y) };
}

const wholeTurn = (angle: number) => ((round(angle) % EDIT_TURN) + EDIT_TURN) % EDIT_TURN;

/* `first`, then `next`. */
export function joined(first: MarkMap, next: MarkMap): MarkMap {
    const moved = mapped(next, first.e, first.f);
    return {
        a: next.a * first.a + next.c * first.b,
        b: next.b * first.a + next.d * first.b,
        c: next.a * first.c + next.c * first.d,
        d: next.b * first.c + next.d * first.d,
        e: moved.x,
        f: moved.y,
    };
}

/* The way back. Every map here has a scale above nothing, so there is one. */
export function backward(map: MarkMap): MarkMap {
    const det = map.a * map.d - map.b * map.c;
    const [a, b, c, d] = [map.d / det, -map.b / det, -map.c / det, map.a / det];
    return { a, b, c, d, e: -(a * map.e + c * map.f), f: -(b * map.e + d * map.f) };
}

/* How much larger a length is after it (the two axes' mean: a resize may round one a little). */
export const mapScale = (map: MarkMap) => (Math.hypot(map.a, map.b) + Math.hypot(map.c, map.d)) / 2;

function step(op: EditOp, size: Size): MarkMap {
    switch (op.op) {
        case 'crop':
            return { ...NONE, e: -op.left, f: -op.top };
        case 'flip':
            return op.direction === 'horizontal'
                ? { ...NONE, a: -1, e: size.width }
                : { ...NONE, d: -1, f: size.height };
        case 'rotate':
            if (op.turns === 1) return { a: 0, b: 1, c: -1, d: 0, e: size.height, f: 0 };
            if (op.turns === 2) return { a: -1, b: 0, c: 0, d: -1, e: size.width, f: size.height };
            return { a: 0, b: -1, c: 1, d: 0, e: 0, f: size.width };
        case 'resize':
            return { ...NONE, a: op.width / size.width, d: op.height / size.height };
        default:
            return NONE;
    }
}

/*
 * From a mark's own upright pixels to the image it is drawn on: a box turned about its middle, a
 * highlight about the middle of what its points span, a text about its first em box's corner.
 */
export function upright(op: EditOp): MarkMap {
    if ((op.op === 'box' || op.op === 'highlight') && op.angle) {
        const area = op.op === 'box' ? rectangle(op, NO_TEXT)! : spanned(op.points, 0);
        return turnedAbout(
            (area.left + area.right) / 2,
            (area.top + area.bottom) / 2,
            op.angle,
            false,
        );
    }
    if (op.op === 'text' && (op.angle || op.mirrored))
        return turnedAbout(op.x, op.y, op.angle, op.mirrored);
    return NONE;
}

type Place = {
    /* The image the mark is drawn on, and the finished picture. */
    here: Size;
    end: Size;
    /* From the one to the other, and from the mark's own upright pixels to the picture. */
    map: MarkMap;
    all: MarkMap;
};

/* Where `ops[index]` is drawn, and how that lies on the finished picture; null when it isn't a mark. */
export function markPlace(source: Size, ops: readonly EditOp[], index: number): Place | null {
    const mark = ops[index];
    if (!isMark(mark)) return null;
    const here = editSize(source.width, source.height, ops.slice(0, index));
    if (!here) return null;
    let size = here;
    let map = NONE;
    for (const op of ops.slice(index + 1)) {
        map = joined(map, step(op, size));
        const after = editSize(size.width, size.height, [op]);
        if (!after) return null;
        size = after;
    }
    return { here, end: size, map, all: joined(upright(mark), map) };
}

/*
 * Every operation's map to the finished picture, by index, with the whole picture's (`whole`) and its
 * size: what drawing or pressing on the list as a whole asks for, in one pass.
 */
export function markMaps(source: Size, ops: readonly EditOp[]) {
    const sizes: Size[] = [];
    let size: Size | null = source;
    for (const op of ops) {
        sizes.push(size);
        size = editSize(size.width, size.height, [op]);
        if (!size) return null;
    }
    const maps: MarkMap[] = Array.from({ length: ops.length });
    let whole = NONE;
    for (let index = ops.length - 1; index >= 0; index--) {
        maps[index] = whole;
        whole = joined(step(ops[index]!, sizes[index]!), whole);
    }
    return { maps, whole, end: size };
}

/* The maps back to every mark's own upright pixels from the finished picture, by index. */
const waysBack = (source: Size, ops: readonly EditOp[]) =>
    markMaps(source, ops)?.maps.map((map, index) => backward(joined(upright(ops[index]!), map))) ??
    null;

/*
 * The least, the usual and the most a mark's size control offers on a `size` picture: a new mark gets the
 * usual one, so it looks the same on a screenshot and on a 48 MP photo.
 */
export function markSizes(kind: Annotation['op'], size: Size): readonly [number, number, number] {
    const short = Math.min(size.width, size.height);
    const [least, most, parts, small, large] =
        kind === 'text'
            ? ([16, EDIT_MAX_TEXT_SIZE, 18, 0.4, 4] as const)
            : kind === 'highlight'
              ? ([8, EDIT_MAX_STROKE, 30, 0.25, 4] as const)
              : ([2, EDIT_MAX_STROKE, 150, 0.25, 4] as const);
    const middle = Math.min(most, Math.max(least, round(short / parts)));
    return [Math.max(1, round(middle * small)), middle, Math.min(most, round(middle * large))];
}

/* A colour in words: a preset's name in lower case, or its hex ("#7C5CBF"). */
export const colourName = (colour: number) =>
    EDIT_PRESETS.find((preset) => preset.colour === colour)?.name.toLowerCase() ??
    colourHex(colour).toUpperCase();

/* A mark's name for a screen reader: "Arrow, red", "Redaction, black", "Text, Hello" (its lines as one). */
export function markName(op: EditOp): string | null {
    switch (op.op) {
        case 'redact':
            return `Redaction, ${colourName(op.colour)}`;
        case 'arrow':
            return `Arrow, ${colourName(op.colour)}`;
        case 'box':
            return `Box, ${colourName(op.colour)}`;
        case 'highlight':
            return `Highlight, ${colourName(op.colour)}`;
        case 'text':
            return `Text, ${op.text.trim().replaceAll('\n', ' ')}`;
        default:
            return null;
    }
}

export type Area = { left: number; top: number; right: number; bottom: number };

/* A box's, redaction's or text's rectangle in its own pixels; null for a mark without one. */
function rectangle(op: Mark, textWidth: TextWidth): Area | null {
    if (op.op === 'redact' || op.op === 'box')
        return {
            left: op.left,
            top: op.top,
            right: op.left + op.width,
            bottom: op.top + op.height,
        };
    if (op.op === 'text')
        return {
            left: op.x,
            top: op.y,
            right: op.x + Math.max(1, textWidth(op)),
            bottom: op.y + textHeight(op.text, op.size),
        };
    return null;
}

/* The rectangle points span, and `by` round it. */
function spanned(points: readonly (readonly [number, number])[], by: number): Area {
    let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of points) {
        left = Math.min(left, x - by);
        top = Math.min(top, y - by);
        right = Math.max(right, x + by);
        bottom = Math.max(bottom, y + by);
    }
    return { left, top, right, bottom };
}

/* Everything a mark draws lies in this rectangle, in its own pixels (a text's as `rectangle` has it). */
function extent(op: Mark, textWidth: TextWidth): Area {
    if (op.op === 'arrow') {
        const half = op.stroke / 2;
        const head = arrowHead(op.stroke) + half;
        return {
            left: Math.min(op.x1 - half, op.x2 - head),
            top: Math.min(op.y1 - half, op.y2 - head),
            right: Math.max(op.x1 + half, op.x2 + head),
            bottom: Math.max(op.y1 + half, op.y2 + head),
        };
    }
    if (op.op === 'highlight') return spanned(op.points, op.stroke / 2);
    const area = rectangle(op, textWidth)!;
    if (op.op !== 'box') return area;
    const half = op.stroke / 2;
    return {
        left: area.left - half,
        top: area.top - half,
        right: area.right + half,
        bottom: area.bottom + half,
    };
}

type Handle = { handle: MarkHandle; x: number; y: number };

/*
 * The handles of a mark in its own upright pixels, the one that turns it aside. An edge too short to keep its middle apart from its corners
 * (`reach`, in the same pixels, round each) has no middle one.
 */
function ownHandles(op: Mark, textWidth: TextWidth, reach: number): Handle[] {
    if (op.op === 'arrow')
        return [
            { handle: 'start', x: op.x1, y: op.y1 },
            { handle: 'end', x: op.x2, y: op.y2 },
        ];
    const area = rectangle(op, textWidth);
    if (!area) return [];
    const { left, top, right, bottom } = area;
    const handles: Handle[] = [
        { handle: 'north-west', x: left, y: top },
        { handle: 'north-east', x: right, y: top },
        { handle: 'south-east', x: right, y: bottom },
        { handle: 'south-west', x: left, y: bottom },
    ];
    if (op.op === 'text') return handles;
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    if (right - left >= 3 * reach)
        handles.push({ handle: 'north', x, y: top }, { handle: 'south', x, y: bottom });
    if (bottom - top >= 3 * reach)
        handles.push({ handle: 'east', x: right, y }, { handle: 'west', x: left, y });
    return handles;
}

/* The rectangle a mark is outlined by, in its own upright pixels. */
const outlined = (op: Mark, textWidth: TextWidth) =>
    rectangle(op, textWidth) ?? extent(op, textWidth);

const turns = (op: Mark) => op.op === 'box' || op.op === 'highlight' || op.op === 'text';

/*
 * Where the handle that turns a mark stands on the picture: `arm` outside the middle of one of its sides,
 * its own top first, the first that is in the picture; for a mark that fills it, `arm` inside its top, or
 * in its middle. None for what isn't turned: an arrow (its ends do it) and a redaction, whose edges stay
 * whole pixels so nothing under them shows through.
 */
function turner(op: Mark, place: Place, textWidth: TextWidth, length: number): Spot | null {
    if (length <= 0 || !turns(op)) return null;
    const { left, top, right, bottom } = outlined(op, textWidth);
    const [x, y] = [(left + right) / 2, (top + bottom) / 2];
    const arm = length / mapScale(place.all);
    const spots = [
        [x, top - arm],
        [x, bottom + arm],
        [left - arm, y],
        [right + arm, y],
        [x, top + arm],
        [x, bottom - arm],
        [x, y],
    ].map(([sx, sy]) => mapped(place.all, sx!, sy!));
    return (
        spots.find(
            (spot) =>
                spot.x >= 0 &&
                spot.x <= place.end.width &&
                spot.y >= 0 &&
                spot.y <= place.end.height,
        ) ?? spots.at(-1)!
    );
}

/* A mark's outline on the picture: four corners, or an arrow's two ends. `all`: from its upright pixels there. */
function outlineOf(op: Mark, all: MarkMap, textWidth: TextWidth): Spot[] {
    if (op.op === 'arrow') return [mapped(all, op.x1, op.y1), mapped(all, op.x2, op.y2)];
    const { left, top, right, bottom } = outlined(op, textWidth);
    return [
        mapped(all, left, top),
        mapped(all, right, top),
        mapped(all, right, bottom),
        mapped(all, left, bottom),
    ];
}

/* Every mark of the list with its outline, in one pass. */
export function markOutlines(source: Size, ops: readonly EditOp[], textWidth: TextWidth) {
    const maps = markMaps(source, ops)?.maps;
    return ops.flatMap((op, index) =>
        maps && isMark(op)
            ? [{ index, op, outline: outlineOf(op, joined(upright(op), maps[index]!), textWidth) }]
            : [],
    );
}

/*
 * Where a mark is on the finished picture: its outline and its handles, the one that turns it last (none
 * for an `arm` of nothing).
 */
export function markShape(
    source: Size,
    ops: readonly EditOp[],
    index: number,
    textWidth: TextWidth,
    near: MarkReach,
): MarkShape | null {
    const place = markPlace(source, ops, index);
    const op = ops[index];
    if (!place || !isMark(op)) return null;
    const { all } = place;
    const outline = outlineOf(op, all, textWidth);
    const handles: MarkShape['handles'] = ownHandles(op, textWidth, near.reach / mapScale(all)).map(
        ({ handle, x, y }) => ({ handle, ...mapped(all, x, y) }),
    );
    const turning = turner(op, place, textWidth, near.arm);
    if (turning) handles.push({ handle: 'rotate', ...turning });
    return { outline, handles };
}

function toSegment(x: number, y: number, ax: number, ay: number, bx: number, by: number) {
    const [vx, vy] = [bx - ax, by - ay];
    const length = vx * vx + vy * vy;
    const t = length > 0 ? clamp(((x - ax) * vx + (y - ay) * vy) / length, 0, 1) : 0;
    return Math.hypot(x - ax - t * vx, y - ay - t * vy);
}

const within = (area: Area, x: number, y: number, by: number) =>
    x >= area.left - by && x <= area.right + by && y >= area.top - by && y <= area.bottom + by;

/* Whether what the mark draws is under (x, y), its own pixels, give or take `slop`. */
function onInk(op: Mark, textWidth: TextWidth, x: number, y: number, slop: number) {
    if (!within(extent(op, textWidth), x, y, slop)) return false;
    if (op.op === 'box') {
        const reach = op.stroke / 2 + slop;
        return !(
            x > op.left + reach &&
            x < op.left + op.width - reach &&
            y > op.top + reach &&
            y < op.top + op.height - reach
        );
    }
    if (op.op === 'arrow') {
        const reach = op.stroke / 2 + slop;
        return (
            toSegment(x, y, op.x1, op.y1, op.x2, op.y2) <= reach ||
            arrowWings(op).some(([wx, wy]) => toSegment(x, y, op.x2, op.y2, wx, wy) <= reach)
        );
    }
    if (op.op === 'highlight') {
        const reach = op.stroke / 2 + slop;
        const last = op.points.length - 1;
        for (let i = 0; i < Math.max(1, last); i++) {
            const [a, b] = [op.points[i]!, op.points[Math.min(i + 1, last)]!];
            if (toSegment(x, y, a[0], a[1], b[0], b[1]) <= reach) return true;
        }
        return false;
    }
    // A redaction and a text are solid to the touch.
    return true;
}

/* The topmost mark whose ink is within `slop` of `at`. */
function inked(
    ops: readonly EditOp[],
    back: readonly MarkMap[],
    at: Spot,
    slop: number,
    textWidth: TextWidth,
): number | null {
    for (let index = ops.length - 1; index >= 0; index--) {
        const op = ops[index];
        if (!isMark(op)) continue;
        const own = mapped(back[index]!, at.x, at.y);
        if (onInk(op, textWidth, own.x, own.y, slop * mapScale(back[index]!))) return index;
    }
    return null;
}

/*
 * The topmost mark whose ink is under `at` (the finished picture's pixels), else the topmost within
 * `slop` of it (a thin stroke's slop never takes what is plainly another mark); null over empty
 * picture. Inside a box's outline is empty.
 */
export function markUnder(
    source: Size,
    ops: readonly EditOp[],
    at: Spot,
    slop: number,
    textWidth: TextWidth,
): number | null {
    const back = waysBack(source, ops);
    if (!back) return null;
    return inked(ops, back, at, 0, textWidth) ?? inked(ops, back, at, slop, textWidth);
}

/*
 * What a press at `at` takes hold of, in this order: a handle of the selected mark (within reach), the
 * ink right under it (the selected mark's, else the topmost's), ink within the slop of it (the same way),
 * and last the inside of the selected box. While `drawing` only the selected mark is taken: a tool draws
 * over the others. Null: empty picture, or a new mark's start.
 *
 * Inside the mark its handles give way (to a quarter of its shorter side, a third of an arrow), so a
 * small mark can still be moved; outside it they reach all the way.
 */
export function markPress(
    source: Size,
    ops: readonly EditOp[],
    selected: number | null,
    drawing: boolean,
    at: Spot,
    { slop, reach, arm }: MarkReach,
    textWidth: TextWidth,
): MarkGrab | null {
    const back = waysBack(source, ops);
    if (!back) return null;
    const held = selected === null ? undefined : ops[selected];
    const mark = isMark(held) ? held : null;
    const own = mark ? mapped(back[selected!]!, at.x, at.y) : { x: 0, y: 0 };
    const scale = mark ? mapScale(back[selected!]!) : 1;
    const area = mark && rectangle(mark, textWidth);
    const inside = area !== null && within(area, own.x, own.y, 0);
    if (mark) {
        const turning = turner(mark, markPlace(source, ops, selected!)!, textWidth, arm);
        if (turning && Math.hypot(at.x - turning.x, at.y - turning.y) <= reach)
            return { index: selected!, handle: 'rotate' };
        let near = reach * scale;
        if (mark.op === 'arrow' && onInk(mark, textWidth, own.x, own.y, 0))
            near = Math.min(near, Math.hypot(mark.x2 - mark.x1, mark.y2 - mark.y1) / 3);
        else if (area && inside)
            near = Math.min(near, Math.min(area.right - area.left, area.bottom - area.top) / 4);
        let nearest: { handle: MarkHandle; distance: number } | null = null;
        for (const { handle, x, y } of ownHandles(mark, textWidth, reach * scale)) {
            const distance = Math.hypot(own.x - x, own.y - y);
            if (distance <= near && (!nearest || distance < nearest.distance))
                nearest = { handle, distance };
        }
        if (nearest) return { index: selected!, handle: nearest.handle };
    }
    for (const by of [0, slop]) {
        if (mark && onInk(mark, textWidth, own.x, own.y, by * scale))
            return { index: selected!, handle: 'move' };
        const other = drawing ? null : inked(ops, back, at, by, textWidth);
        if (other !== null) return { index: other, handle: 'move' };
    }
    return mark && inside ? { index: selected!, handle: 'move' } : null;
}

/*
 * The mark a drag of a tool from one point of the picture to another draws on it: a redaction covers
 * every pixel it touches and stays inside the image, a box and an arrow may run past its edge. Null for
 * a drag too short to be one (`least`, in the picture's pixels): a click.
 */
export function drawnMark(
    tool: 'redact' | 'box' | 'arrow',
    from: Spot,
    to: Spot,
    size: Size,
    look: { colour: number; stroke: number },
    least: number,
): Mark | null {
    const { colour, stroke } = look;
    if (tool === 'arrow') {
        if (Math.hypot(to.x - from.x, to.y - from.y) < least) return null;
        const [x1, y1, x2, y2] = [from.x, from.y, to.x, to.y].map(round) as [
            number,
            number,
            number,
            number,
        ];
        return { op: 'arrow', x1, y1, x2, y2, colour, stroke };
    }
    const [x0, x1] = [from.x, to.x].map((x) => clamp(x, 0, size.width)) as [number, number];
    const [y0, y1] = [from.y, to.y].map((y) => clamp(y, 0, size.height)) as [number, number];
    if (Math.abs(x1 - x0) < least || Math.abs(y1 - y0) < least) return null;
    const blank = { left: 0, top: 0, width: 1, height: 1, colour };
    const area = { left: x0, top: y0, right: x0, bottom: y0 };
    const corner = stretched(area, 'south-east', x1 - x0, y1 - y0);
    if (tool === 'redact') {
        const [left, right] = covering(corner.left, corner.right, size.width);
        const [top, bottom] = covering(corner.top, corner.bottom, size.height);
        return { ...blank, op: 'redact', left, top, width: right - left, height: bottom - top };
    }
    const [left, top] = [round(corner.left), round(corner.top)];
    return {
        ...blank,
        op: 'box',
        left,
        top,
        width: Math.max(1, round(corner.right) - left),
        height: Math.max(1, round(corner.bottom) - top),
        stroke,
        angle: 0,
    };
}

/* `op` moved by whole pixels of its own; a redaction stays inside its image. */
function moved(op: Mark, dx: number, dy: number, size: Size): Mark {
    const [x, y] = [round(dx), round(dy)];
    switch (op.op) {
        case 'redact':
            return {
                ...op,
                left: clamp(op.left + x, 0, size.width - op.width),
                top: clamp(op.top + y, 0, size.height - op.height),
            };
        case 'box':
            return { ...op, left: op.left + x, top: op.top + y };
        case 'arrow':
            return { ...op, x1: op.x1 + x, y1: op.y1 + y, x2: op.x2 + x, y2: op.y2 + y };
        case 'highlight':
            return {
                ...op,
                points: op.points.map(([px, py]): [number, number] => [px + x, py + y]),
            };
        case 'text':
            return { ...op, x: op.x + x, y: op.y + y };
    }
}

/* A rectangle with the held edges moved, turned the right way round when one passed the other. */
function stretched(area: Area, handle: MarkHandle, dx: number, dy: number): Area {
    const held = edges(handle);
    const left = area.left + (held.west ? dx : 0);
    const right = area.right + (held.east ? dx : 0);
    const top = area.top + (held.north ? dy : 0);
    const bottom = area.bottom + (held.south ? dy : 0);
    return {
        left: Math.min(left, right),
        top: Math.min(top, bottom),
        right: Math.max(left, right),
        bottom: Math.max(top, bottom),
    };
}

const edges = (handle: MarkHandle) => ({
    west: handle.endsWith('west'),
    east: handle.endsWith('east'),
    north: handle.startsWith('north'),
    south: handle.startsWith('south'),
});

/* The whole pixels from `low` to `high`, every one they touch, at least one, inside [0, most]. */
function covering(low: number, high: number, most: number) {
    const start = clamp(Math.floor(low), 0, most - 1);
    return [start, clamp(Math.ceil(high), start + 1, most)] as const;
}

/* The middle of a mark in its own upright pixels. */
function middle(op: Mark, textWidth: TextWidth): Spot {
    const { left, top, right, bottom } = outlined(op, textWidth);
    return { x: (left + right) / 2, y: (top + bottom) / 2 };
}

/*
 * `op` turned to `angle` about its middle, which stays where it is (a text's corner, whole pixels, moves
 * round it).
 */
function turnedTo(op: Mark, angle: number, textWidth: TextWidth): Mark {
    if (op.op === 'box' || op.op === 'highlight') return { ...op, angle };
    if (op.op !== 'text') return op;
    const own = middle(op, textWidth);
    const held = mapped(upright(op), own.x, own.y);
    const from = way(turnedAbout(0, 0, angle, op.mirrored), own.x - op.x, own.y - op.y);
    return { ...op, x: round(held.x - from.x), y: round(held.y - from.y), angle };
}

const angleOf = (op: Mark) => ('angle' in op ? op.angle : 0);

/* Every 15 degrees, for a turn with Shift held. */
const TURN_STEP = 150;
/* A turn let go of within 2 degrees of upright or a quarter turn is that. */
const TURN_NEAR = 20;

/*
 * `ops[index]` after a drag of `handle` from one point of the finished picture to another, both held to
 * the picture, so what was grabbed never leaves it. Worked out from the mark as it was when the drag
 * began, never from the step before. An edge dragged past the opposite one turns the box over; a
 * redaction stays inside its image and covers every pixel it touches; a text's corner changes its size,
 * the opposite corner staying, never under eight screen pixels a line (`unit`: the picture's pixels in
 * one of the screen's); a turned mark's edges and corners move along its own sides. The turning handle
 * turns it about its middle, onto a quarter turn when near one, or (`stepped`) by whole steps of 15
 * degrees. Null when there is nothing to drag (or a list the rules refuse).
 */
export function dragMark(
    source: Size,
    ops: readonly EditOp[],
    index: number,
    handle: MarkHandle,
    from: Spot,
    to: Spot,
    textWidth: TextWidth,
    unit: number,
    stepped = false,
): Mark | null {
    const place = markPlace(source, ops, index);
    const op = ops[index];
    if (!place || !isMark(op)) return null;
    const back = backward(place.map);
    const held = (spot: Spot) =>
        mapped(back, clamp(spot.x, 0, place.end.width), clamp(spot.y, 0, place.end.height));
    const [start, end] = [held(from), held(to)];
    const after =
        handle === 'rotate'
            ? rotated(
                  op,
                  mapped(back, from.x, from.y),
                  mapped(back, to.x, to.y),
                  textWidth,
                  stepped,
              )
            : dragged(op, handle, { x: end.x - start.x, y: end.y - start.y }, place.here, {
                  width: op.op === 'text' ? Math.max(1, textWidth(op)) : 0,
                  least: Math.max(1, Math.ceil(8 * unit * mapScale(back))),
              });
    return after && editSize(place.here.width, place.here.height, [after]) ? after : null;
}

/* Turned about its middle as the way there from it turned, both points on the image it is drawn on. */
function rotated(op: Mark, from: Spot, to: Spot, textWidth: TextWidth, stepped: boolean) {
    if (!turns(op)) return null;
    const own = middle(op, textWidth);
    const about = mapped(upright(op), own.x, own.y);
    const at = (spot: Spot) => (Math.atan2(spot.y - about.y, spot.x - about.x) * 1_800) / Math.PI;
    let angle = angleOf(op) + at(to) - at(from);
    const quarter = round(angle / 900) * 900;
    if (stepped) angle = round(angle / TURN_STEP) * TURN_STEP;
    else if (Math.abs(angle - quarter) <= TURN_NEAR) angle = quarter;
    return turnedTo(op, wholeTurn(angle), textWidth);
}

function dragged(
    op: Mark,
    handle: MarkHandle,
    by: Spot,
    size: Size,
    text: { width: number; least: number },
): Mark | null {
    if (handle === 'move') return moved(op, by.x, by.y, size);
    if (op.op === 'arrow') {
        if (handle === 'start') return { ...op, x1: round(op.x1 + by.x), y1: round(op.y1 + by.y) };
        if (handle === 'end') return { ...op, x2: round(op.x2 + by.x), y2: round(op.y2 + by.y) };
        return null;
    }
    if (handle === 'start' || handle === 'end') return null;
    if (op.op === 'redact') {
        const area = stretched(rectangle(op, NO_TEXT)!, handle, by.x, by.y);
        const [left, right] = covering(area.left, area.right, size.width);
        const [top, bottom] = covering(area.top, area.bottom, size.height);
        return { ...op, left, top, width: right - left, height: bottom - top };
    }
    // As the mark's own sides lie.
    const own = upright(op);
    const along = way(backward(own), by.x, by.y);
    if (op.op === 'box') {
        const area = stretched(rectangle(op, NO_TEXT)!, handle, along.x, along.y);
        const [left, top] = [round(area.left), round(area.top)];
        const width = Math.max(1, round(area.right) - left);
        const height = Math.max(1, round(area.bottom) - top);
        if (!op.angle) return { ...op, left, top, width, height };
        // Its new middle, carried to the image, is what it turns about from now on.
        const about = mapped(own, left + width / 2, top + height / 2);
        return {
            ...op,
            left: round(about.x - width / 2),
            top: round(about.y - height / 2),
            width,
            height,
        };
    }
    const { west, north, east, south } = edges(handle);
    // A highlighter's stroke only moves and turns.
    if (op.op !== 'text' || west === east || north === south) return null;
    const tall = textHeight(op.text, op.size);
    // Along the diagonal from the corner that stays to the one held.
    const across = west ? -text.width : text.width;
    const down = north ? -tall : tall;
    const share =
        ((across + along.x) * across + (down + along.y) * down) / (across * across + down * down);
    const made = clamp(round(op.size * share), Math.min(text.least, op.size), EDIT_MAX_TEXT_SIZE);
    // The corner that stays is as far from the first as the text is now large.
    const less = 1 - made / op.size;
    const shift = way(own, west ? text.width * less : 0, north ? tall * less : 0);
    return { ...op, x: round(op.x + shift.x), y: round(op.y + shift.y), size: made };
}

/*
 * How far `ops[index]` is turned as the finished picture shows it, in tenths of a degree clockwise; null
 * for what isn't turned (an arrow, a redaction).
 */
export function markAngle(source: Size, ops: readonly EditOp[], index: number): number | null {
    const place = markPlace(source, ops, index);
    const op = ops[index];
    return place && isMark(op) && turns(op)
        ? angleAfter(place.map, angleOf(op), false).angle
        : null;
}

/*
 * `ops[index]` turned by `by` tenths of a degree, clockwise on the finished picture, about its middle: a
 * key's step. A step of 15 degrees or more lands on whole steps of it.
 */
export function turnMark(
    source: Size,
    ops: readonly EditOp[],
    index: number,
    by: number,
    textWidth: TextWidth,
): Mark | null {
    const place = markPlace(source, ops, index);
    const op = ops[index];
    if (!place || !isMark(op) || !turns(op)) return null;
    const step = mirrors(place.map) ? -by : by;
    let angle = angleOf(op) + step;
    // The next whole step the way it is turned.
    if (Math.abs(step) >= TURN_STEP)
        angle = (step > 0 ? Math.floor : Math.ceil)(angle / TURN_STEP) * TURN_STEP;
    return turnedTo(op, wholeTurn(angle), textWidth);
}

/*
 * An angle and a mirroring as they are after `map`: a quarter turn adds to the angle, a flip turns it the
 * other way and mirrors what has a left and a right.
 */
function angleAfter(map: MarkMap, angle: number, mirrored: boolean) {
    const side = mirrors(map) ? -1 : 1;
    const quarters = Math.atan2(map.b * side, map.a * side) / (Math.PI / 2);
    return {
        angle: wholeTurn(round(quarters) * 900 + side * angle),
        mirrored: mirrored !== mirrors(map),
    };
}

/*
 * `op` on another image, `map` away and `size` large, so that it looks there as it did: its points and
 * sizes to whole pixels, a box's sides with a quarter turn, a text turned and mirrored with it. Null where
 * it would be past what an operation holds.
 */
function carried(op: Mark, map: MarkMap, size: Size): Mark | null {
    const scaled = (value: number) => Math.max(1, round(value * mapScale(map)));
    const spot = (x: number, y: number) => {
        const at = mapped(map, x, y);
        return [round(at.x), round(at.y)] as [number, number];
    };
    // A box and a highlight are the same turned half round, so a flip of either is its angle the other way.
    const other = (angle: number) => (mirrors(map) ? wholeTurn(-angle) : angle);
    let made: Mark;
    if (op.op === 'arrow') {
        const [[x1, y1], [x2, y2]] = [spot(op.x1, op.y1), spot(op.x2, op.y2)];
        made = { ...op, x1, y1, x2, y2, stroke: scaled(op.stroke) };
    } else if (op.op === 'highlight') {
        made = {
            ...op,
            points: op.points.map(([x, y]) => spot(x, y)),
            stroke: scaled(op.stroke),
            angle: other(op.angle),
        };
    } else if (op.op === 'text') {
        const [x, y] = spot(op.x, op.y);
        made = { ...op, x, y, size: scaled(op.size), ...angleAfter(map, op.angle, op.mirrored) };
    } else {
        const a = mapped(map, op.left, op.top);
        const b = mapped(map, op.left + op.width, op.top + op.height);
        const [x0, x1] = [Math.min(a.x, b.x), Math.max(a.x, b.x)];
        const [y0, y1] = [Math.min(a.y, b.y), Math.max(a.y, b.y)];
        if (op.op === 'redact') {
            const [left, right] = covering(x0, x1, size.width);
            const [top, bottom] = covering(y0, y1, size.height);
            made = { ...op, left, top, width: right - left, height: bottom - top };
        } else {
            const [left, top] = [round(x0), round(y0)];
            made = {
                ...op,
                left,
                top,
                width: Math.max(1, round(x1) - left),
                height: Math.max(1, round(y1) - top),
                stroke: scaled(op.stroke),
                angle: other(op.angle),
            };
        }
    }
    return editSize(size.width, size.height, [made]) ? made : null;
}

/*
 * The way from the image `ops[from]` is drawn on to the one `ops[to]` acts on, forward or back along the
 * list, and that image's size.
 */
function placeOn(source: Size, ops: readonly EditOp[], from: number, to: number) {
    const [first, last] = [Math.min(from, to), Math.max(from, to)];
    const start = editSize(source.width, source.height, ops.slice(0, first));
    const played = start && markMaps(start, ops.slice(first, last));
    if (!start || !played) return null;
    return from <= to
        ? { map: played.whole, size: played.end }
        : { map: backward(played.whole), size: start };
}

/*
 * The list with `ops[index]` past its neighbour above or below, or past all of them, looking the same
 * where nothing is over or under it: it goes to the other side of any crop, turn, flip or resize in
 * between as that leaves it. Null at the end already, for a redaction (which stays where it is in the
 * list, before any later resize could blend what it hides into its edge; a mark goes over or under it),
 * and where it would be too large on the other side of a resize.
 */
export function reorderMark(
    source: Size,
    ops: readonly EditOp[],
    index: number,
    order: MarkOrder,
): { ops: EditOp[]; index: number } | null {
    const op = ops[index];
    if (!isMark(op) || op.op === 'redact') return null;
    const others = ops.flatMap((other, at) => (isMark(other) && at !== index ? [at] : []));
    const above = others.filter((at) => at > index);
    const below = others.filter((at) => at < index);
    const to = {
        forward: above[0],
        front: above.at(-1),
        backward: below.at(-1),
        back: below[0],
    }[order];
    if (to === undefined) return null;
    const there = placeOn(source, ops, index, to);
    const made = there && carried(op, there.map, there.size);
    if (!made) return null;
    const list = [...ops.slice(0, index), ...ops.slice(index + 1)];
    list.splice(to, 0, made);
    return { ops: list, index: to };
}

/*
 * `ops[index]` moved by (dx, dy) of the finished picture's pixels, at least one of its own along the way
 * asked: an arrow key's step. A mark stops with its middle at the picture's edge, and a redaction at
 * its image's.
 */
export function nudgeMark(
    source: Size,
    ops: readonly EditOp[],
    index: number,
    dx: number,
    dy: number,
    textWidth: TextWidth,
): Mark | null {
    const place = markPlace(source, ops, index);
    const op = ops[index];
    if (!place || !isMark(op)) return null;
    const back = backward(place.map);
    const whole = (value: number) =>
        Math.abs(value) < 1e-9 ? 0 : Math.sign(value) * round(Math.max(1, Math.abs(value)));
    const after = moved(
        op,
        whole(back.a * dx + back.c * dy),
        whole(back.b * dx + back.d * dy),
        place.here,
    );
    // Further from the picture than it was, and its middle past the edge: it stays.
    const away = (mark: Mark) => {
        const area = extent(mark, textWidth);
        const at = mapped(
            joined(upright(mark), place.map),
            (area.left + area.right) / 2,
            (area.top + area.bottom) / 2,
        );
        return (
            Math.abs(at.x - clamp(at.x, 0, place.end.width)) +
            Math.abs(at.y - clamp(at.y, 0, place.end.height))
        );
    };
    const gone = away(after);
    return gone > 0 && gone >= away(op) ? op : after;
}

/*
 * A copy of `ops[index]` set `by` pixels of the finished picture right and down of it (left and up where
 * there is no room), to go right after it in the list.
 */
export function copyMark(
    source: Size,
    ops: readonly EditOp[],
    index: number,
    by: number,
    textWidth: TextWidth,
): Mark | null {
    const op = ops[index];
    const copy = nudgeMark(source, ops, index, by, by, textWidth);
    if (!copy || !op) return null;
    return sameOp(copy, op) ? nudgeMark(source, ops, index, -by, -by, textWidth) : copy;
}

/* Whether two operations are the same edit: every field of each, by value. */
export function sameOp(a: EditOp, b: EditOp): boolean {
    if (a === b) return true;
    const [left, right] = [a as Record<string, unknown>, b as Record<string, unknown>];
    const fields = Object.keys(left);
    return (
        fields.length === Object.keys(right).length &&
        fields.every((field) =>
            field === 'points'
                ? samePoints(left[field] as Points, right[field] as Points | undefined)
                : left[field] === right[field],
        )
    );
}
type Points = readonly (readonly [number, number])[];
const samePoints = (a: Points, b: Points | undefined) =>
    a === b || (a.length === b?.length && a.every(([x, y], i) => x === b[i]![0] && y === b[i]![1]));

/* Whether two lists are the same edit: what is unsaved is told by this, never by their lengths. */
export const sameOps = (a: readonly EditOp[], b: readonly EditOp[]) =>
    a === b || (a.length === b.length && a.every((op, i) => sameOp(op, b[i]!)));

/*
 * Where a text's letters are, in its own upright pixels from its corner: as this client's font draws them,
 * colour glyphs, accents and letters that run left included; null when it can't be told.
 */
export type TextInk = (op: Extract<EditOp, { op: 'text' }>) => Area | null;

/*
 * Whether a save of `now` hides something the last save of this session (`saved`, empty before the
 * first) left to be seen: a redaction in `now` that covers anything not already covered in `saved`. The
 * version that save left in the file's history would then still show it, so the save asks first.
 *
 * A redaction counts as saved only when `saved` has one over the same pixels after the same crops, turns,
 * flips and resizes, and every mark under it now that touches it was under that one, looking exactly the
 * same there (in whatever order, before or after whichever turn), each matched to one of its own. Where
 * marks that look alike make it unclear which was seen, it asks: one more of them under it than there was,
 * or one over it. Anything else asks: a new redaction, one moved or resized, one whose image an undone or
 * redone crop changed, one now over a mark that was beside it, above it or different. A new colour over
 * the same place hides nothing more, and a redaction under another is asked about for itself. A text whose
 * letters can't be told touches, and is covered by nothing.
 *
 * And while a redaction covers any of a text, it asks unless every text the saved version shows is still
 * shown as it was (`showsLess`): the one taken away, changed or covered may say what is hidden here, and
 * the history would show it. By place and looks alone, never by what the words say: two that read the same
 * needn't be the same letters.
 *
 * Every list is read once and each mark compared as it lies on the source, so a list as long as an edit
 * holds costs a few comparisons a mark and redaction (`work` counts them, for the test that says so).
 */
export function hidesMore(
    source: Size,
    saved: readonly EditOp[],
    now: readonly EditOp[],
    textInk: TextInk,
    work: { steps: number } = { steps: 0 },
): boolean {
    const here = laid(source, now);
    if (!here) return now.some((op) => op.op === 'redact');
    const redactions = lastRedactions(now, here);
    if (!redactions.size) return false;
    const there = laid(source, saved);
    if (!there) return true;
    work.steps += now.length + saved.length;
    // How many of the crops, turns, flips and resizes are the same from the start.
    const [steps, wasSteps] = [now.filter(isGeometry), saved.filter(isGeometry)];
    let alike = 0;
    while (alike < steps.length && wasSteps[alike] && sameOp(steps[alike]!, wasSteps[alike]!))
        alike++;
    const known = lastRedactions(saved, there);
    const pairs: [number, number][] = [];
    for (const [place, index] of redactions) {
        const before = known.get(place);
        if (before === undefined || here.at[index]!.after > alike) return true;
        pairs.push([index, before]);
    }
    // The places in `saved` of the marks that look so, in order.
    const looked = new Map<string, number[]>();
    saved.forEach((op, index) => {
        if (!isMark(op)) return;
        const seen = look(op, there.at[index]!.toSource);
        const places = looked.get(seen);
        if (places) places.push(index);
        else looked.set(seen, [index]);
    });
    const counted = new Map<string, number>();
    const marks: Laid[] = [];
    now.forEach((op, index) => {
        if (!isMark(op)) return;
        const { toSource } = here.at[index]!;
        const seen = look(op, toSource);
        const before = counted.get(seen) ?? 0;
        counted.set(seen, before + 1);
        const places = looked.get(seen) ?? [];
        const reach = reachOnSource(op, toSource, textInk);
        marks.push({ op, index, was: places.at(-1), matched: places.length > before, reach });
    });
    work.steps += marks.length + saved.length;
    // What a redaction may hide: any mark but another redaction, which is asked about for itself.
    const covered = marks.filter(({ op }) => op.op !== 'redact');
    let hidesText = false;
    for (const [index, before] of pairs) {
        // One pixel more each way, for what a resize's filter and an edge's smoothing spread.
        const area = areaOnSource(now[index] as Rect, here.at[index]!.toSource, 1);
        for (const { op, index: at, was, matched, reach } of covered) {
            if (at > index) break;
            work.steps++;
            // As low in `saved` as a redaction must lie over: over the last of its looks, where it is one of them.
            const more = !matched || was === undefined || was >= before;
            if (!more && (hidesText || op.op !== 'text')) continue;
            if (reach && !meets(reach, area)) continue;
            if (more) return true;
            hidesText = true;
        }
    }
    return hidesText && showsLess({ saved, there, looked }, { here, marks }, textInk, work);
}

/*
 * A mark of the list being saved: the last place in the saved one of the marks that look the same, whether
 * it is one of them (there were as many), and where it may draw, null when that can't be told.
 */
type Laid = {
    op: Mark;
    index: number;
    was: number | undefined;
    matched: boolean;
    reach: Reach | null;
};

/*
 * Whether any text the saved version shows is no longer shown as it was. It shows one whose letters its
 * last crop left any of, unless one redaction lies over all of those. It is as it was where a mark looks
 * exactly so, no crop took more of it, the picture is no smaller, and nothing new touches it, over or under
 * it, nor was anything brought over it. (A redaction put over it has asked already.)
 */
function showsLess(
    {
        saved,
        there,
        looked,
    }: { saved: readonly EditOp[]; there: Way; looked: Map<string, number[]> },
    { here, marks }: { here: Way; marks: readonly Laid[] },
    textInk: TextInk,
    work: { steps: number },
) {
    const smaller =
        here.pixel.x > there.pixel.x * (1 + 1e-9) || here.pixel.y > there.pixel.y * (1 + 1e-9);
    // The last place now of the marks that looked as the one last at `was` did.
    const still = new Map<number, number>();
    for (const { was, index } of marks) if (was !== undefined) still.set(was, index);
    const known = saved.flatMap((op, over) =>
        op.op === 'redact'
            ? [{ over, area: areaOnSource(op, there.at[over]!.toSource, 0).area }]
            : [],
    );
    // Of texts that look the same the last lies over the others, and is the one seen.
    for (const places of looked.values()) {
        const index = places.at(-1)!;
        const op = saved[index]!;
        if (op.op !== 'text') continue;
        const letters = lettersOnSource(op, there.at[index]!.toSource, textInk(op));
        const seen = letters ? shared(letters.area, there.seen) : there.seen;
        if (seen.left >= seen.right || seen.top >= seen.bottom) continue;
        const at = still.get(index);
        const changed =
            smaller ||
            !holds(here.seen, seen) ||
            at === undefined ||
            marks.some((mark) => {
                work.steps++;
                const fresh = mark.was === undefined;
                const touches =
                    mark.op.op === 'redact'
                        ? fresh && mark.index < at
                        : fresh || (mark.index > at && mark.was! < index);
                return touches && (!mark.reach || !letters || meets(mark.reach, letters));
            });
        if (!changed) continue;
        const hidden = known.some(({ over, area }) => {
            work.steps++;
            return over > index && holds(area, seen);
        });
        if (!hidden) return true;
    }
    return false;
}

/* What two rectangles share; none of it where the left is past the right, or the top the bottom. */
const shared = (a: Area, b: Area): Area => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
});

/* Whether all of `inner` is in `outer`, but for what rounding leaves. */
const holds = (outer: Area, inner: Area) =>
    inner.left >= outer.left - 1e-6 &&
    inner.top >= outer.top - 1e-6 &&
    inner.right <= outer.right + 1e-6 &&
    inner.bottom <= outer.bottom + 1e-6;

/*
 * A list played: each operation's way from the image it acts on back to the source, and how many crops,
 * turns, flips and resizes come before it; what of the source is in the finished picture, and how much of
 * it one of that picture's pixels is, across and down.
 */
type Way = { at: { toSource: MarkMap; after: number }[]; seen: Area; pixel: Spot };
function laid(source: Size, ops: readonly EditOp[]): Way | null {
    const at: Way['at'] = [];
    let size = source;
    let toSource = NONE;
    let after = 0;
    for (const op of ops) {
        at.push({ toSource, after });
        const next = editSize(size.width, size.height, [op]);
        if (!next) return null;
        if (isGeometry(op)) {
            toSource = joined(backward(step(op, size)), toSource);
            after++;
        }
        size = next;
    }
    const whole = { left: 0, top: 0, right: size.width, bottom: size.height };
    return {
        at,
        seen: reachOf(whole, toSource).area,
        pixel: {
            x: Math.abs(toSource.a) + Math.abs(toSource.c),
            y: Math.abs(toSource.b) + Math.abs(toSource.d),
        },
    };
}

/*
 * The last redaction of each place (its pixels, after so many crops, turns, flips and resizes): what an
 * earlier one there hides is under this one too.
 */
function lastRedactions(ops: readonly EditOp[], { at }: Way) {
    const last = new Map<string, number>();
    ops.forEach((op, index) => {
        if (op.op === 'redact')
            last.set([at[index]!.after, op.left, op.top, op.width, op.height].join(), index);
    });
    return last;
}

/*
 * What a mark looks like on the source, to a millionth of a pixel: two marks with the same look draw the
 * same letters, strokes and colours in the same place, however each was turned, flipped or resized to get
 * there. Marks that draw the same may have different looks (an arrow drawn backwards and a line); those ask.
 */
function look(op: Mark, toSource: MarkMap) {
    const map = joined(upright(op), toSource);
    const spot = (x: number, y: number) => {
        const at = mapped(map, x, y);
        return [at.x, at.y];
    };
    const fixed = (values: number[]) => values.map((value) => Math.round(value * 1e6) + 0).join();
    // A round stroke on the source: how wide, and stretched which way where a resize rounded one side.
    const stroke = (wide: number) => [
        (map.a * map.a + map.c * map.c) * wide * wide,
        (map.a * map.b + map.c * map.d) * wide * wide,
        (map.b * map.b + map.d * map.d) * wide * wide,
    ];
    switch (op.op) {
        case 'redact': {
            const { left, top, right, bottom } = areaOnSource(op, toSource, 0).area;
            return `redact ${op.colour} ${fixed([left, top, right, bottom])}`;
        }
        case 'arrow':
            return `arrow ${op.colour} ${fixed([...spot(op.x1, op.y1), ...spot(op.x2, op.y2), ...stroke(op.stroke)])}`;
        case 'highlight':
            return `highlight ${op.colour} ${fixed([...op.points.flatMap(([x, y]) => spot(x, y)), ...stroke(op.stroke)])}`;
        case 'box': {
            // Its middle and its two half sides, whichever way round and whichever comes first.
            const half = (x: number, y: number) => {
                const to = way(map, x, y);
                const back = to.x < -1e-9 || (Math.abs(to.x) <= 1e-9 && to.y < 0);
                return back ? [-to.x, -to.y] : [to.x, to.y];
            };
            const sides = [half(op.width / 2, 0), half(0, op.height / 2)].sort(
                (a, b) => a[0]! - b[0]! || a[1]! - b[1]!,
            );
            const middle = spot(op.left + op.width / 2, op.top + op.height / 2);
            return `box ${op.colour} ${fixed([...middle, ...sides.flat(), ...stroke(op.stroke)])}`;
        }
        case 'text':
            return `text ${op.colour} ${fixed([...spot(op.x, op.y), ...[map.a, map.b, map.c, map.d].map((value) => value * op.size)])} ${op.text}`;
    }
}

/* A rectangle turned any way on the source, and the upright one round it. */
type Reach = { corners: readonly Spot[]; area: Area };
function reachOf(own: Area, toSource: MarkMap): Reach {
    const corners = cornersOf(own).map(({ x, y }) => mapped(toSource, x, y));
    const [xs, ys] = [corners.map(({ x }) => x), corners.map(({ y }) => y)];
    return {
        corners,
        area: {
            left: Math.min(...xs),
            top: Math.min(...ys),
            right: Math.max(...xs),
            bottom: Math.max(...ys),
        },
    };
}

/* Everything a mark may draw, on the source; null when that can't be told. */
function reachOnSource(op: Mark, toSource: MarkMap, textInk: TextInk): Reach | null {
    const own = op.op === 'text' ? textReach(op, textInk(op)) : extent(op, NO_TEXT);
    return own && reachOf(own, joined(upright(op), toSource));
}

/* A text's own letters on the source, no wider than they are; null when where they are can't be told. */
function lettersOnSource(op: Extract<EditOp, { op: 'text' }>, toSource: MarkMap, ink: Area | null) {
    if (!ink || ![ink.left, ink.top, ink.right, ink.bottom].every(Number.isFinite)) return null;
    const own = {
        left: op.x + ink.left,
        top: op.y + ink.top,
        right: op.x + ink.right,
        bottom: op.y + ink.bottom,
    };
    return reachOf(own, joined(upright(op), toSource));
}

/* A redaction's pixels on the source, and `more` of them each way. */
const areaOnSource = ({ left, top, width, height }: Rect, toSource: MarkMap, more: number) =>
    reachOf(
        {
            left: left - more,
            top: top - more,
            right: left + width + more,
            bottom: top + height + more,
        },
        toSource,
    );

const cornersOf = ({ left, top, right, bottom }: Area): Spot[] => [
    { x: left, y: top },
    { x: right, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
];

const meets = (a: Reach, b: Reach) =>
    a.area.left < b.area.right &&
    b.area.left < a.area.right &&
    a.area.top < b.area.bottom &&
    b.area.top < a.area.bottom &&
    overlaps(a.corners, b.corners);

/*
 * Everything a text draws, in its own upright pixels: its letters where the font has them, its em boxes,
 * and half an em more each way. Null when where its letters are can't be told.
 */
export function textReach(op: Extract<EditOp, { op: 'text' }>, ink: Area | null): Area | null {
    if (!ink || ![ink.left, ink.top, ink.right, ink.bottom].every(Number.isFinite)) return null;
    const over = op.size / 2;
    return {
        left: op.x + Math.min(0, ink.left) - over,
        top: op.y + Math.min(0, ink.top) - over,
        right: op.x + Math.max(0, ink.right) + over,
        bottom: op.y + Math.max(textHeight(op.text, op.size), ink.bottom) + over,
    };
}

/* Two rectangles, each turned any way: apart when a line along a side of either has one on each side of it. */
export function overlaps(a: readonly Spot[], b: readonly Spot[]) {
    const sides = [a, b].flatMap((shape) =>
        [shape[1]!, shape[3]!].map((next) => ({
            x: next.x - shape[0]!.x,
            y: next.y - shape[0]!.y,
        })),
    );
    return !sides.some((side) => {
        const along = (shape: readonly Spot[]) => shape.map(({ x, y }) => x * side.x + y * side.y);
        const [p, q] = [along(a), along(b)];
        return Math.max(...p) <= Math.min(...q) || Math.max(...q) <= Math.min(...p);
    });
}
