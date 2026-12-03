import { describe, expect, test } from 'vitest';
import { swipeAllowed, swipeAxis, swipeFrom, swipeOffset, swipeStep, swipeVelocity } from './swipe';

/*
 * A phone 390 pixels wide. A swipe that should change the file and doesn't strands the person on
 * it; one that changes the file when they meant to scroll or tap loses their place.
 */
const width = 390;

describe('swipe', () => {
    test('a move within the slop is nothing yet; then across or along by its angle', () => {
        expect(swipeAxis(6, 3)).toBeNull();
        expect(swipeAxis(-30, 5)).toBe('across');
        // A scroll down a document that drifts sideways stays a scroll.
        expect(swipeAxis(12, 40)).toBe('along');
        // Diagonal is a scroll: the page keeps the gestures it already had.
        expect(swipeAxis(20, 20)).toBe('along');
    });

    test('a short move stays on the file', () => {
        expect(swipeStep({ dx: -60, dy: 4, velocity: -0.1, width })).toBe(0);
        expect(swipeStep({ dx: 60, dy: 0, velocity: 0.05, width })).toBe(0);
    });

    test('a long move across goes on: left to the next file, right to the previous', () => {
        expect(swipeStep({ dx: -110, dy: 10, velocity: 0, width })).toBe(1);
        expect(swipeStep({ dx: 110, dy: -10, velocity: 0, width })).toBe(-1);
        // The boundary itself: a quarter of the width.
        expect(swipeStep({ dx: -width / 4, dy: 0, velocity: 0, width })).toBe(1);
        expect(swipeStep({ dx: -(width / 4 - 1), dy: 0, velocity: 0, width })).toBe(0);
    });

    test('how far is from the file’s own place, however far the finger went; a flick is the finger’s', () => {
        // Caught 200 right of its place and brought slowly to it: that file stays.
        expect(swipeStep({ dx: -200, from: 0, dy: 2, velocity: -0.1, width })).toBe(0);
        // On past it by a quarter: the next one.
        expect(swipeStep({ dx: -300, from: -100, dy: 2, velocity: -0.1, width })).toBe(1);
        // Caught near its place and dragged a little further out than a quarter: back to the previous.
        expect(swipeStep({ dx: 40, from: 110, dy: 2, velocity: 0.1, width })).toBe(-1);
        // Brought nearer its place, though still far out: never the other way than the finger.
        expect(swipeStep({ dx: -60, from: 140, dy: 2, velocity: -0.1, width })).toBe(0);
        // A second quick flick on the first one’s slide goes on at once.
        expect(swipeStep({ dx: -60, from: 140, dy: 2, velocity: -0.9, width })).toBe(1);
    });

    test('a move that ended more down than across does not step, however far it went', () => {
        expect(swipeStep({ dx: -200, dy: 260, velocity: -1, width })).toBe(0);
    });

    test('a quick flick goes on though short; a slip of a tap or a flick back does not', () => {
        expect(swipeStep({ dx: -40, dy: 2, velocity: -0.6, width })).toBe(1);
        expect(swipeStep({ dx: 40, dy: 2, velocity: 0.6, width })).toBe(-1);
        // Fast but barely moved: a tap.
        expect(swipeStep({ dx: -8, dy: 0, velocity: -0.9, width })).toBe(0);
        // Dragged left, then flicked back right: it settles, not a step either way.
        expect(swipeStep({ dx: -60, dy: 0, velocity: 0.8, width })).toBe(0);
    });

    test('no swipe while editing, on an earlier version, with one file, or zoomed in', () => {
        const ok = { editing: false, version: false, files: 3, zoom: 1 };
        expect(swipeAllowed(ok)).toBe(true);
        expect(swipeAllowed({ ...ok, editing: true })).toBe(false);
        expect(swipeAllowed({ ...ok, version: true })).toBe(false);
        expect(swipeAllowed({ ...ok, files: 1 })).toBe(false);
        expect(swipeAllowed({ ...ok, zoom: 1.6 })).toBe(false);
    });

    test('past the first or last file the content only gives a little', () => {
        expect(swipeOffset(80, true, true)).toBe(80);
        expect(swipeOffset(80, false, true)).toBe(20);
        expect(swipeOffset(-80, true, false)).toBe(-20);
    });

    test('a finger that lands on content still sliding goes on from where it is', () => {
        // The next file, 300 from its place, and one springing back from past the first file.
        for (const [at, previous, next] of [
            [300, true, false],
            [20, false, true],
            [-20, true, false],
        ] as const)
            expect(swipeOffset(swipeFrom(at, previous, next), previous, next)).toBe(at);
        // Followed all the way to its place, and giving only a little past it.
        expect(swipeOffset(swipeFrom(300, true, false) - 300, true, false)).toBeCloseTo(0);
        expect(swipeOffset(swipeFrom(300, true, false) - 380, true, false)).toBe(-20);
    });

    test('the speed is the end of the move: a slow drag that ends in a flick reads as a flick', () => {
        const samples = [
            { x: 300, t: 0 },
            { x: 290, t: 400 },
            { x: 280, t: 800 },
            { x: 240, t: 850 },
            { x: 200, t: 900 },
        ];
        expect(swipeVelocity(samples, 910)).toBeCloseTo(-0.8);
        // The same move held still for a moment before lifting has no speed left.
        expect(swipeVelocity(samples, 1000)).toBe(0);
        expect(swipeVelocity([])).toBe(0);
    });
});
