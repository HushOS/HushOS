import type { PhotoMonth } from '@hushos/crypto/photo-index';

/*
 * Where every photo of the timeline stands on the page, worked out from the months alone: tiles are
 * squares and headings one height, so nothing has to be drawn to know where 2014 is. Only the rows near
 * the screen are ever drawn (components/photos/photo-grid.tsx).
 */

export type GridShape = {
    columns: number;
    /* A tile's side, the space between two, and a month's heading with the space above it. */
    tile: number;
    gap: number;
    heading: number;
    /* The page's text size: 16, or what the reader has set. Whatever holds words grows with it. */
    rem: number;
};
export type GridLayout = GridShape & {
    months: readonly (PhotoMonth & { top: number; rows: number; bottom: number })[];
    height: number;
    count: number;
};

/*
 * How large the photos are: at least this many stand in a row, and more where there is room for them at
 * about `SIDES` pixels. The same on the phones (PhotoSize in PhotoPlaces.swift and PhotoPlaces.kt).
 */
export const SIZES = [2, 3, 5, 8] as const;
export type PhotoSize = (typeof SIZES)[number];
const SIDES: Record<PhotoSize, number> = { 2: 194, 3: 128, 5: 80, 8: 51 };
export const largerThan = (size: PhotoSize) => SIZES[SIZES.indexOf(size) - 1];
export const smallerThan = (size: PhotoSize) => SIZES[SIZES.indexOf(size) + 1];
/* Smaller than this, what is written on a photo would cover it. */
export const MARKED = 64;

/* At three, eight beside the sidebar at 1280. */
type Page = { phone: boolean; rem?: number };
export function shapeOf(
    width: number,
    { phone, rem = 16, size = 3 }: Page & { size?: PhotoSize },
): GridShape {
    const gap = phone ? 2 : 4;
    const columns = Math.max(size, Math.round((width + gap) / (SIDES[size] + gap)));
    const tile = Math.max(1, (width - gap * (columns - 1)) / columns);
    return { columns, gap, tile, heading: 3 * rem, rem };
}

/* Of photos fingers have made this large: no larger or smaller than there are sizes. */
export function heldTile(tile: number, width: number, page: Page) {
    const [largest, smallest] = [2, 8].map(
        (size) => shapeOf(width, { ...page, size: size as PhotoSize }).tile,
    );
    return Math.min(largest!, Math.max(smallest!, tile));
}
/* The size whose rows are shown then: they reach over the page's sides, so there is never a gap beside them. */
export const sizeUnder = (tile: number, width: number, page: Page): PhotoSize =>
    SIZES.find((size) => shapeOf(width, { ...page, size }).tile <= tile + 0.01) ?? 8;
/* The size they go on to: as many times larger as the other is smaller. */
export function nearestSize(tile: number, width: number, page: Page): PhotoSize {
    const off = (size: PhotoSize) =>
        Math.abs(Math.log(shapeOf(width, { ...page, size }).tile / tile));
    return SIZES.reduce((best, size) => (off(size) < off(best) ? size : best));
}

/* A photo and where in it, in parts of its side: what fingers hold. */
export type Grip = { photo: number; x: number; y: number };
/* At a point, or the nearest to it. `count` must not be 0. */
export function gripAt(layout: GridLayout, x: number, y: number): Grip {
    const photo = photoNear(layout, x, y);
    const { left, top } = placeOf(layout, photo);
    const part = (from: number) => Math.min(1, Math.max(0, from / layout.tile));
    return { photo, x: part(x - left), y: part(y - top) };
}
/*
 * How the photos are drawn for what is held to be at a point: so many times larger, and moved by so much.
 * Sideways only as far as the rows reach over the page's sides.
 */
export function heldAt(layout: GridLayout, grip: Grip, tile: number, x: number, y: number) {
    const { left, top } = placeOf(layout, grip.photo);
    const scale = tile / layout.tile;
    const width = layout.columns * (layout.tile + layout.gap) - layout.gap;
    return {
        scale,
        left: Math.min(0, Math.max(width * (1 - scale), x - scale * (left + grip.x * layout.tile))),
        top: y - scale * (top + grip.y * layout.tile),
    };
}

/*
 * Whether the date's handle stands in for the scroll bar: from two screens of photos. It stays until they are
 * down to one and a half, since the scroll bar takes room itself, and the photos stand anew without it.
 */
export const hasHandle = (layout: GridLayout, screen: number, had: boolean) =>
    screen > 0 && layout.height >= (had ? 1.5 : 2) * screen;

export function layoutOf(months: readonly PhotoMonth[], shape: GridShape): GridLayout {
    let top = 0;
    const laid = months.map((month) => {
        const rows = Math.ceil(month.count / shape.columns);
        const bottom = top + shape.heading + rows * shape.tile + (rows - 1) * shape.gap;
        const placed = { ...month, top, rows, bottom };
        top = bottom + shape.gap;
        return placed;
    });
    return {
        ...shape,
        months: laid,
        height: laid.at(-1)?.bottom ?? 0,
        count: months.reduce((sum, { count }) => sum + count, 0),
    };
}

/* The last of `months` that `before` is true for; months stand in order, so it is halved to. */
function lastMonth(
    { months }: GridLayout,
    before: (month: GridLayout['months'][number]) => boolean,
) {
    let low = 0;
    let high = months.length - 1;
    while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (before(months[middle]!)) low = middle;
        else high = middle - 1;
    }
    return low;
}
/* The month at a height, the first above the page and the last below it. */
export const monthAt = (layout: GridLayout, y: number) =>
    lastMonth(layout, (month) => month.top <= y);
/* The month a photo is in, by its place in the timeline. */
export const monthOf = (layout: GridLayout, photo: number) =>
    lastMonth(layout, (month) => month.first <= photo);

/* Where a photo's tile is. */
export function placeOf(layout: GridLayout, photo: number) {
    const month = layout.months[monthOf(layout, photo)]!;
    const row = Math.floor((photo - month.first) / layout.columns);
    return {
        top: month.top + layout.heading + row * (layout.tile + layout.gap),
        left: ((photo - month.first) % layout.columns) * (layout.tile + layout.gap),
    };
}

/*
 * The photo nearest a point, for a drag: in a gap the one before it, over a month's heading that month's
 * first, past the end of a row its last. `count` must not be 0.
 */
export function photoNear(layout: GridLayout, x: number, y: number) {
    const step = layout.tile + layout.gap;
    const month = layout.months[monthAt(layout, y)]!;
    const row = Math.floor((y - month.top - layout.heading) / step);
    const column = Math.min(layout.columns - 1, Math.max(0, Math.floor(x / step)));
    if (row < 0) return month.first;
    const inMonth = Math.min(row, month.rows - 1) * layout.columns + column;
    return month.first + Math.min(month.count - 1, inMonth);
}

/* What of each month is between two heights: the photos of its rows there, from `from` up to `to`. */
export type Shown = { month: number; from: number; to: number };
export function shownBetween(layout: GridLayout, top: number, bottom: number): Shown[] {
    const shown: Shown[] = [];
    if (!layout.months.length) return shown;
    const step = layout.tile + layout.gap;
    for (let at = monthAt(layout, top); at < layout.months.length; at++) {
        const month = layout.months[at]!;
        if (month.top >= bottom) break;
        if (month.bottom < top) continue;
        const tiles = month.top + layout.heading;
        const first = Math.max(0, Math.floor((top - tiles) / step));
        const last = Math.min(month.rows, Math.ceil((bottom - tiles) / step));
        shown.push({
            month: at,
            from: month.first + Math.min(month.count, first * layout.columns),
            to: month.first + Math.min(month.count, Math.max(first, last) * layout.columns),
        });
    }
    return shown;
}

/*
 * The photo a key moves to from `photo`: sideways to the next in order, up and down to the one above or
 * below it, the last of a row that is shorter.
 */
export type Step = 'left' | 'right' | 'up' | 'down';
export function stepFrom(layout: GridLayout, photo: number, step: Step) {
    if (step === 'left') return Math.max(0, photo - 1);
    if (step === 'right') return Math.min(layout.count - 1, photo + 1);
    const { columns, months } = layout;
    const at = monthOf(layout, photo);
    const month = months[at]!;
    const inMonth = photo - month.first;
    const column = inMonth % columns;
    const row = Math.floor(inMonth / columns) + (step === 'up' ? -1 : 1);
    if (row >= 0 && row < month.rows)
        return month.first + Math.min(month.count - 1, row * columns + column);
    const next = months[step === 'up' ? at - 1 : at + 1];
    if (!next) return photo;
    return (
        next.first +
        Math.min(next.count - 1, (step === 'up' ? (next.rows - 1) * columns : 0) + column)
    );
}

const MONTH = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const DAY = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' });
export const monthName = ({ year, month }: Pick<PhotoMonth, 'year' | 'month'>) => {
    const day = new Date(Date.UTC(2000, month - 1));
    // Date.UTC takes a year below 100 for one of the last century's.
    day.setUTCFullYear(year);
    return MONTH.format(day);
};
/* A photo as a screen reader hears it: what it is, and the day it was taken. */
export const photoName = (video: boolean, clock: number) =>
    `${video ? 'Video' : 'Photo'}, ${DAY.format(clock)}`;
/* 0:12, 1:02:03; nothing for a length nobody knows. */
export function lengthName(ms: number | null) {
    if (!ms) return null;
    const seconds = Math.max(1, Math.round(ms / 1000));
    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    if (!parts[0]) parts.shift();
    return parts.map((part, at) => (at ? String(part).padStart(2, '0') : part)).join(':');
}
