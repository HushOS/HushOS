// @vitest-environment node
import { expect, test } from 'vitest';
import { smallAt, smallUnder } from './preview-row';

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
