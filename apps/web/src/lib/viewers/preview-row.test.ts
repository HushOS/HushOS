// @vitest-environment node
import { expect, test } from 'vitest';
import { reached, smallAt, smallUnder } from './preview-row';

test('no two overlap as the row slides, and the one in the middle has a wider gap on both sides', () => {
    for (let now = 5; now <= 6; now += 0.1) {
        const places = Array.from({ length: 12 }, (_, at) => smallAt(at - now));
        for (const [at, { left }] of places.entries()) {
            const before = places[at - 1];
            if (before) expect(left - before.left - before.width).toBeGreaterThanOrEqual(1.9);
        }
    }
    const [before, middle, after] = [smallAt(-1), smallAt(0), smallAt(1)];
    expect(middle.width).toBeGreaterThan(after.width);
    expect(middle.left - before.left - before.width).toBeCloseTo(10);
    expect(after.left - middle.left - middle.width).toBeCloseTo(10);
});

test('a press opens the one that is drawn there, also in a gap and past either end', () => {
    for (const now of [0, 3, 3.4, 8])
        for (let at = 0; at < 9; at++) {
            const { left, width } = smallAt(at - now);
            for (const x of [left + 1, left + width / 2, left + width - 1])
                expect(smallUnder(x, now, 9)).toBe(at);
        }
    expect(smallUnder(smallAt(1).left - 2, 4, 9)).toBe(5);
    expect(smallUnder(-5_000, 3, 9)).toBe(0);
    expect(smallUnder(5_000, 3, 9)).toBe(8);
});

/* Fails if the slider stands still before one that can't be opened yet, with others behind it. */
test('one that can’t be opened yet is passed over, on the side it was asked for', () => {
    const there = (at: number) => [null, 'b', null, null, 'e', null][at] ?? null;
    expect(reached(2, 1, 6, 9, there)).toBe('e');
    expect(reached(3, 4, 6, 9, there)).toBe('b');
    // The last, asked for by its key: the nearest before it, and never back past the open one.
    expect(reached(5, 1, 6, 9, there)).toBe('e');
    expect(reached(5, 4, 6, 9, there)).toBeNull();
    // Of 50,000 not yet there, only those the viewer has beside the open one are looked at.
    let looked = 0;
    expect(reached(2, 1, 50_000, 50, () => (looked++, null))).toBeNull();
    expect(looked).toBe(50);
});
