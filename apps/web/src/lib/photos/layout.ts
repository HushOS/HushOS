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

/* As many as fit at about 128px, three at least: eight beside the sidebar at 1280, three on a phone. */
export function shapeOf(
    width: number,
    { phone, rem = 16 }: { phone: boolean; rem?: number },
): GridShape {
    const gap = phone ? 2 : 4;
    const columns = Math.max(3, Math.round((width + gap) / (128 + gap)));
    const tile = (width - gap * (columns - 1)) / columns;
    return { columns, gap, tile, heading: 3 * rem, rem };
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
