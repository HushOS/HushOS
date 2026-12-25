// @vitest-environment node
import { describe, expect, test } from 'vitest';
import {
    gripAt,
    hasHandle,
    heldAt,
    heldTile,
    largerThan,
    layoutOf,
    lengthName,
    monthAt,
    monthName,
    monthOf,
    nearestSize,
    photoName,
    photoNear,
    placeOf,
    shapeOf,
    shownBetween,
    SIZES,
    sizeUnder,
    smallerThan,
    stepFrom,
} from './layout';

/* Months of these many photos, newest first from June 2024. */
const months = (...counts: number[]) =>
    counts.map((count, at) => ({
        year: 2024 - Math.floor((at + 6) / 12),
        month: ((5 - at + 120) % 12) + 1,
        first: counts.slice(0, at).reduce((sum, n) => sum + n, 0),
        count,
    }));
const SHAPE = { columns: 3, tile: 100, gap: 10, heading: 50, rem: 16 };
/* Rows: 2, 1, 3. Tops: 0, 270, 430. */
const layout = layoutOf(months(5, 3, 7), SHAPE);

/* What a person sees between two heights, worked out tile by tile. */
const seen = (top: number, bottom: number) =>
    Array.from({ length: layout.count }, (_, photo) => photo).filter((photo) => {
        const at = placeOf(layout, photo).top;
        return at < bottom && at + SHAPE.tile > top;
    });

describe('where every photo stands', () => {
    test('as many columns as fit, three at least, and tiles that fill the width', () => {
        expect(shapeOf(1052, { phone: false }).columns).toBe(8);
        for (const width of [320, 390, 430])
            expect(shapeOf(width, { phone: true }).columns).toBe(3);
        for (const width of [320, 768, 1052, 1720]) {
            const { columns, tile, gap } = shapeOf(width, { phone: false });
            expect(columns * tile + (columns - 1) * gap).toBeCloseTo(width);
        }
    });

    test('two, three, five or eight in a row on a phone, and more of the same size on a wider page', () => {
        for (const width of [320, 390, 430])
            expect(SIZES.map((size) => shapeOf(width, { phone: true, size }).columns)).toEqual([
                2, 3, 5, 8,
            ]);
        expect(SIZES.map((size) => shapeOf(1052, { phone: false, size }).columns)).toEqual([
            5, 8, 13, 19,
        ]);
        expect([largerThan(2), smallerThan(2), largerThan(8), smallerThan(8)]).toEqual([
            undefined,
            3,
            5,
            undefined,
        ]);
    });

    test('no two photos overlap, and none stands on a heading', () => {
        const taken = new Set<string>();
        for (let photo = 0; photo < layout.count; photo++) {
            const { top, left } = placeOf(layout, photo);
            const month = layout.months[monthOf(layout, photo)]!;
            expect(top).toBeGreaterThanOrEqual(month.top + SHAPE.heading);
            expect(top + SHAPE.tile).toBeLessThanOrEqual(month.bottom);
            expect(left + SHAPE.tile).toBeLessThanOrEqual(320);
            expect(taken.has(`${top} ${left}`)).toBe(false);
            taken.add(`${top} ${left}`);
        }
        expect(layout.height).toBe(layout.months.at(-1)!.bottom);
    });

    test('whatever is on the screen is drawn, at every height, and little beside it', () => {
        for (let top = -200; top < layout.height + 50; top += 7) {
            const drawn = shownBetween(layout, top, top + 240).flatMap(({ from, to }) =>
                Array.from({ length: to - from }, (_, at) => from + at),
            );
            expect(drawn).toEqual([...new Set(drawn)]);
            for (const photo of seen(top, top + 240)) expect(drawn).toContain(photo);
            for (const photo of drawn) {
                const at = placeOf(layout, photo).top;
                expect(at).toBeLessThan(top + 240);
                expect(at + SHAPE.tile + SHAPE.gap).toBeGreaterThan(top);
            }
        }
    });

    test('a jump to any month finds it from its height alone', () => {
        const many = layoutOf(
            months(...Array.from({ length: 150 }, (_, at) => (at % 40) + 1)),
            SHAPE,
        );
        for (const [at, month] of many.months.entries()) {
            expect(monthAt(many, month.top)).toBe(at);
            expect(monthAt(many, month.bottom)).toBe(at);
            expect(monthOf(many, month.first)).toBe(at);
            expect(monthOf(many, month.first + month.count - 1)).toBe(at);
        }
        expect(monthAt(many, -500)).toBe(0);
        expect(monthAt(many, 1e9)).toBe(149);
    });

    test('twice the text makes room for its months and leaves the photos their size', () => {
        const usual = shapeOf(390, { phone: true });
        const large = shapeOf(390, { phone: true, rem: 32 });
        expect(large.heading).toBe(2 * usual.heading);
        expect([large.columns, large.tile]).toEqual([usual.columns, usual.tile]);
    });

    test('the date’s handle comes at two screens, and room it takes itself doesn’t send it away', () => {
        const screen = layout.height / 2;
        expect(hasHandle(layout, screen, false)).toBe(true);
        expect(hasHandle(layout, screen + 1, false)).toBe(false);
        expect(hasHandle(layout, screen + 1, true)).toBe(true);
        expect(hasHandle(layout, layout.height, true)).toBe(false);
        expect(hasHandle(layout, 0, false)).toBe(false);
    });

    test('nothing at all: no height and nothing drawn', () => {
        const none = layoutOf([], SHAPE);
        expect(none.height).toBe(0);
        expect(shownBetween(none, 0, 1000)).toEqual([]);
    });
});

describe('the arrow keys', () => {
    // 0 1 2 / 3 4 | 5 6 7 | 8 9 10 / 11 12 13 / 14
    test.each([
        [0, 'left', 0],
        [4, 'right', 5],
        [14, 'right', 14],
        [1, 'down', 4],
        // The row below is shorter: its last.
        [2, 'down', 4],
        // Into the next month, one row on, and back to the last row of the one before.
        [3, 'down', 5],
        [7, 'down', 10],
        [6, 'up', 4],
        [7, 'up', 4],
        [10, 'up', 7],
        [13, 'down', 14],
        [14, 'down', 14],
        [2, 'up', 2],
    ] as const)('from %i, %s goes to %i', (from, step, to) => {
        expect(stepFrom(layout, from, step)).toBe(to);
    });
});

describe('its words', () => {
    test('months, also of the first hundred years', () => {
        expect(monthName({ year: 2024, month: 6 })).toBe('June 2024');
        expect(monthName({ year: 1902, month: 12 })).toBe('December 1902');
        expect(monthName({ year: 24, month: 1 })).toMatch(/^January 0*24$/);
    });
    test('a photo by its own clock, wherever this device is', () => {
        expect(photoName(false, Date.UTC(2024, 5, 14, 23, 30))).toBe('Photo, 14 June 2024');
        expect(photoName(true, Date.UTC(2024, 5, 14, 0, 5))).toBe('Video, 14 June 2024');
    });
    test.each([
        [null, null],
        [0, null],
        [400, '0:01'],
        [12_000, '0:12'],
        [59_600, '1:00'],
        [3_723_000, '1:02:03'],
    ])('%s ms is %s', (ms, said) => {
        expect(lengthName(ms)).toBe(said);
    });
});

describe('the photo under a drag', () => {
    test('every point of a tile, and of the gap after it, is that photo', () => {
        for (let photo = 0; photo < layout.count; photo++) {
            const { top, left } = placeOf(layout, photo);
            for (const [x, y] of [
                [0, 0],
                [99, 99],
                [105, 105],
            ])
                // Past the end of a month there is its last.
                expect(photoNear(layout, left + x!, top + y!)).toBe(photo);
        }
    });

    test('over a heading it is that month’s first, past a short row its last, and beside the list the nearest', () => {
        const [, may, april] = layout.months;
        expect(photoNear(layout, 250, may!.top + 10)).toBe(may!.first);
        // June: five in rows of three.
        expect(photoNear(layout, 310, 50 + 110 + 10)).toBe(4);
        expect(photoNear(layout, -40, 60)).toBe(0);
        expect(photoNear(layout, 4_000, 60)).toBe(2);
        expect(photoNear(layout, 10, -500)).toBe(0);
        expect(photoNear(layout, 4_000, 90_000)).toBe(april!.first + april!.count - 1);
    });
});

describe('held by two fingers', () => {
    const page = { phone: true };
    const width = 390;
    const at = (size: (typeof SIZES)[number]) =>
        layoutOf(months(5, 30, 61), shapeOf(width, { ...page, size }));

    test('goes on to the size it is nearest to, as many times larger as the other is smaller', () => {
        for (const size of SIZES) {
            const { tile } = at(size);
            expect(nearestSize(tile * 1.1, width, page)).toBe(size);
            expect(nearestSize(tile / 1.1, width, page)).toBe(size);
        }
        // Between five and three the middle is 98.7, not the 101.8 halfway.
        expect(nearestSize(100, width, page)).toBe(3);
        expect(heldTile(1, width, page)).toBe(at(8).tile);
        expect(heldTile(999, width, page)).toBe(at(2).tile);
    });

    test('between two sizes the rows reach over both sides, never short of one', () => {
        for (let tile = at(8).tile; tile < at(2).tile; tile += 3) {
            const layout = at(sizeUnder(tile, width, page));
            expect(layout.tile).toBeLessThanOrEqual(tile + 0.01);
            for (const x of [0, 137, width]) {
                const { left, scale } = heldAt(layout, gripAt(layout, x, 300), tile, x, 300);
                expect(left).toBeLessThanOrEqual(0);
                expect(left + scale * width).toBeGreaterThanOrEqual(width - 0.01);
            }
        }
        expect(sizeUnder(at(3).tile, width, page)).toBe(3);
        expect(sizeUnder(at(3).tile - 1, width, page)).toBe(5);
    });

    test('what is held stays under the fingers, there and at another size', () => {
        const [three, five] = [at(3), at(5)];
        // In the middle of the seventh photo of the second month, its height on the page.
        const { top, left } = placeOf(three, 11);
        const grip = gripAt(three, left + three.tile * 0.25, top + three.tile * 0.75);
        expect(grip.photo).toBe(11);
        expect([grip.x, grip.y].map((part) => part.toFixed(2))).toEqual(['0.25', '0.75']);
        for (const layout of [three, five]) {
            const tile = layout.tile * 1.3;
            const drawn = heldAt(layout, grip, tile, 200, 40);
            const place = placeOf(layout, 11);
            expect(drawn.top + drawn.scale * (place.top + layout.tile * 0.75)).toBeCloseTo(40);
            const x = drawn.left + drawn.scale * (place.left + layout.tile * 0.25);
            if (drawn.left < 0 && drawn.left > width * (1 - drawn.scale) + 0.01)
                expect(x).toBeCloseTo(200);
        }
        // At a size's own places nothing is moved aside.
        expect(heldAt(five, grip, five.tile, 200, 40).left).toBeCloseTo(0);
    });

    test('over a heading or past the end of a row the nearest photo is held, at its edge', () => {
        const layout = at(3);
        expect(gripAt(layout, 100, 1)).toMatchObject({ photo: 0, y: 0 });
        const { top } = placeOf(layout, 4);
        expect(gripAt(layout, width - 1, top + 5)).toMatchObject({ photo: 4, x: 1 });
    });
});
