import type { MarkHandle, Spot } from './edit-marks';
import type { Rect, Size } from './edit-ops';

/*
 * The image editor's crop box while it is being chosen (docs/editing-design.md, "As built: a crop's
 * shape"): the ratio picked or typed, the shape Shift holds, and the box a drag leaves, always whole
 * pixels inside the image. What it ends as is an ordinary crop operation.
 *
 * A shape is two whole numbers, across by down, never a fraction: a typed one is in hundredths, the box's
 * own is its pixels, so 2.39:1 and a 3,119 by 2,041 box are both exactly what they are. A box of a shape
 * has its longer side in whole pixels and the other from it, within half a pixel. Pure; the core's twin is
 * crates/hushos-core/src/tools/image_crop.rs, which the phones call, and both are held to
 * e2e/fixtures/images/edit/crop.json, stated by crop.py beside it.
 */

/* Proportions, across by down. */
export type CropShape = { across: number; down: number };

/* All but Custom follow the image: 4:3 is 3 wide by 4 tall on a portrait one. */
export type CropPick = 'free' | 'square' | '4:3' | '3:2' | '16:9' | 'custom';
export const CROP_PICKS: readonly { pick: CropPick; label: string }[] = [
    { pick: 'free', label: 'Free' },
    { pick: 'square', label: 'Square' },
    { pick: '4:3', label: '4:3' },
    { pick: '3:2', label: '3:2' },
    { pick: '16:9', label: '16:9' },
    { pick: 'custom', label: 'Custom' },
];
const FIXED: Record<Exclude<CropPick, 'free' | 'custom'>, readonly [number, number]> = {
    square: [1, 1],
    '4:3': [4, 3],
    '3:2': [3, 2],
    '16:9': [16, 9],
};

/* A drag of the box: what it held, where it began, and where it is. */
export type CropGrab = { start: Rect; handle: MarkHandle; from: Spot; to: Spot };

/* The crop being chosen, as one value: every function here takes one and gives the next. */
export type Crop = {
    box: Rect;
    pick: CropPick;
    /* The shape the box keeps; null while it is free. */
    shape: CropShape | null;
    /* The shape a free box keeps while Shift is down: its own when Shift went down. */
    held: CropShape | null;
    /* Custom's two fields, as typed. */
    across: string;
    down: string;
    /* What the fields say: the box's own shape until a number is typed, null while one of them is no number. */
    asked: CropShape | null;
    /* The fields to mark: not a number this takes, or a ratio this image has no box of. */
    acrossWrong: boolean;
    downWrong: boolean;
    grab: CropGrab | null;
};

/* The largest number a field takes, in hundredths. */
const MOST = 1_000_000;
/* The largest number a box's own shape is shown in whole numbers with (16 : 9, not 92 : 91). */
const SMALL = 20;

const round = (value: number) => Math.floor(value + 0.5);
const between = (value: number, least: number, most: number) =>
    round(Math.min(Math.max(value, least), Math.max(least, most)));
/* `value * by / of` to the nearest whole number, a half up: whole numbers throughout, so exact. */
const scaled = (value: number, by: number, of: number) =>
    Math.floor((2 * value * by + of) / (2 * of));

/* Whether the image has a box of `shape` with a pixel on its shorter side. */
const holds = (size: Size, { across, down }: CropShape) =>
    size.width * down >= across && size.height * across >= down;

/* The largest box of `shape`, centred. */
function fitted(size: Size, shape: CropShape): Rect {
    let width = size.width;
    let height = scaled(width, shape.down, shape.across);
    if (height > size.height) {
        height = size.height;
        width = scaled(height, shape.across, shape.down);
    }
    width = Math.min(Math.max(1, width), size.width);
    height = Math.max(1, height);
    return {
        left: Math.floor((size.width - width) / 2),
        top: Math.floor((size.height - height) / 2),
        width,
        height,
    };
}

/*
 * A field's number in hundredths: a whole number or up to two decimals, with a full stop or a comma, from
 * 0.01 to 10,000; null for anything else.
 */
function hundredths(text: string) {
    const match = /^(\d*)(?:[.,](\d{0,2}))?$/.exec(text.trim());
    if (!match) return null;
    const [, whole = '', part = ''] = match;
    if (!whole && !part) return null;
    const value = Number(whole) * 100 + Number(part.padEnd(2, '0'));
    return value >= 1 && value <= MOST ? value : null;
}

/*
 * A box's own shape as its two fields show it: its proportions in small whole numbers where it has them,
 * else so many to 1, rounded.
 */
function shown({ width, height }: Size): [string, string] {
    let [of, rest] = [width, height];
    while (rest > 0) [of, rest] = [rest, of % rest];
    if (width / of <= SMALL && height / of <= SMALL)
        return [String(width / of), String(height / of)];
    return width >= height
        ? [String(scaled(width, 100, height) / 100), '1']
        : ['1', String(scaled(height, 100, width) / 100)];
}

/* The box a drag leaves: whole pixels inside the image, at least one a side, what isn't dragged where it was. */
function dragged(size: Size, { start, handle, from, to }: CropGrab, shape: CropShape | null): Rect {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const { left, top } = start;
    const right = left + start.width;
    const bottom = top + start.height;
    if (handle === 'move')
        return {
            ...start,
            left: between(left + dx, 0, size.width - start.width),
            top: between(top + dy, 0, size.height - start.height),
        };
    const west = handle.includes('west');
    const east = handle.includes('east');
    const north = handle.includes('north');
    const south = handle.includes('south');
    if (!shape) {
        const l = west ? between(left + dx, 0, right - 1) : left;
        const r = east ? between(right + dx, left + 1, size.width) : right;
        const t = north ? between(top + dy, 0, bottom - 1) : top;
        const b = south ? between(bottom + dy, top + 1, size.height) : bottom;
        return { left: l, top: t, width: r - l, height: b - t };
    }
    // What the pointer asks for, in boxes of the shape: for a corner, the point of its diagonal nearest the pointer.
    const { across, down } = shape;
    const wide = start.width + (west ? -dx : dx);
    const tall = start.height + (north ? -dy : dy);
    const times =
        !north && !south
            ? wide / across
            : !west && !east
              ? tall / down
              : (wide * across + tall * down) / (across * across + down * down);
    const roomX = west ? right : size.width - left;
    const roomY = north ? bottom : size.height - top;
    const lying = across >= down;
    const [long, short] = lying ? [across, down] : [down, across];
    const [room, other] = lying ? [roomX, roomY] : [roomY, roomX];
    // The longest whose other side still has room, and the shortest whose other side is a pixel.
    const most = Math.max(
        1,
        Math.min(room, Math.floor((long * (2 * other + 1) - 1) / (2 * short))),
    );
    const least = Math.min(scaled(long, 1, short), most);
    const length = between(times * long, least, most);
    const breadth = Math.min(Math.max(1, scaled(length, short, long)), other);
    const [width, height] = lying ? [length, breadth] : [breadth, length];
    return {
        left: west ? right - width : left,
        top: north ? bottom - height : top,
        width,
        height,
    };
}

/* Crop as it opens: the whole image, free. */
export const startCrop = (size: Size): Crop => ({
    box: { left: 0, top: 0, width: size.width, height: size.height },
    pick: 'free',
    shape: null,
    held: null,
    across: '',
    down: '',
    asked: null,
    acrossWrong: false,
    downWrong: false,
    grab: null,
});

/*
 * A ratio picked: the largest box of it, centred; Free and Custom leave the box, Custom keeping the shape
 * it has.
 */
export function pickCrop(size: Size, crop: Crop, pick: CropPick): Crop {
    if (pick === 'custom' && crop.pick === pick) return crop;
    const next = { ...startCrop(size), box: crop.box, pick };
    if (pick === 'free') return next;
    if (pick === 'custom') {
        const own = { across: crop.box.width, down: crop.box.height };
        const [across, down] = shown(crop.box);
        return { ...next, across, down, shape: own, asked: own };
    }
    const [long, short] = FIXED[pick];
    const shape =
        size.height > size.width ? { across: short, down: long } : { across: long, down: short };
    return { ...next, box: fitted(size, shape), shape };
}

/* The box of what the fields ask for, where the image has one; else the box as it is, both marked. */
function settled(size: Size, crop: Crop): Crop {
    if (!crop.asked) return crop;
    if (!holds(size, crop.asked))
        return { ...crop, acrossWrong: true, downWrong: true, grab: null };
    return {
        ...crop,
        box: fitted(size, crop.asked),
        shape: crop.asked,
        acrossWrong: false,
        downWrong: false,
        grab: null,
    };
}

/*
 * Custom's fields as typed: a ratio they give is the largest box of it, centred, never turned with the
 * image; anything else leaves the box and is marked.
 */
export function typeCrop(size: Size, crop: Crop, across: string, down: string): Crop {
    if (crop.pick !== 'custom' || (crop.across === across && crop.down === down)) return crop;
    const a = hundredths(across);
    const d = hundredths(down);
    return settled(size, {
        ...crop,
        across,
        down,
        asked: a !== null && d !== null ? { across: a, down: d } : null,
        acrossWrong: a === null,
        downWrong: d === null,
    });
}

/* Custom's two numbers the other way round. */
export function swapCrop(size: Size, crop: Crop): Crop {
    if (crop.pick !== 'custom') return crop;
    return settled(size, {
        ...crop,
        across: crop.down,
        down: crop.across,
        asked: crop.asked && { across: crop.asked.down, down: crop.asked.across },
        acrossWrong: crop.downWrong,
        downWrong: crop.acrossWrong,
    });
}

/* The box as the drag has it, with the shape it keeps now. */
const again = (size: Size, crop: Crop): Crop =>
    crop.grab ? { ...crop, box: dragged(size, crop.grab, crop.shape ?? crop.held) } : crop;

/*
 * Shift going down or up: a free box keeps the shape it has while it is down, from that moment, in the
 * middle of a drag too. With a ratio it changes nothing.
 */
export function shiftCrop(size: Size, crop: Crop, down: boolean): Crop {
    if (crop.shape || (crop.held !== null) === down) return crop;
    const own = { across: crop.box.width, down: crop.box.height };
    return again(size, { ...crop, held: down ? own : null });
}

/* The box, a corner or an edge taken hold of. */
export const grabCrop = (crop: Crop, handle: MarkHandle, at: Spot): Crop => ({
    ...crop,
    grab: { start: crop.box, handle, from: at, to: at },
});

export const dragCrop = (size: Size, crop: Crop, to: Spot): Crop =>
    crop.grab ? again(size, { ...crop, grab: { ...crop.grab, to } }) : crop;

export const releaseCrop = (crop: Crop): Crop => (crop.grab ? { ...crop, grab: null } : crop);
