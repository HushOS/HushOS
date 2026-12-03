import { expect, test } from 'vitest';
import type { EditOp } from './edit-ops';
import { screenPainter } from './edit-screen';

/*
 * The screen's picture, drawn on a canvas that only notes where: a redaction that covers the whole of the
 * finished picture covers the whole of the canvas, whatever the screen's smaller copy rounds to. Drawn at
 * another scale than the photo under it, it would leave a strip of what the saved file hides in sight.
 */
function painted(source: { width: number; height: number }, copy: number, ops: EditOp[]) {
    const filled: number[][] = [];
    const context = {
        clearRect() {},
        save() {},
        restore() {},
        setTransform() {},
        drawImage() {},
        fillRect: (...rect: number[]) => filled.push(rect),
    };
    const canvas = { width: 0, height: 0, getContext: () => context };
    const bitmap = {
        width: Math.max(1, Math.round(source.width * copy)),
        height: Math.max(1, Math.round(source.height * copy)),
    };
    screenPainter(bitmap as ImageBitmap, source).draw(canvas as unknown as HTMLCanvasElement, ops);
    return { canvas, filled };
}

const whole = (width: number, height: number): EditOp => ({
    op: 'redact',
    left: 0,
    top: 0,
    width,
    height,
    colour: 0,
});

test.each([
    [1, 1],
    [3, 2],
    [7, 401],
    [333, 5],
    [1001, 777],
])('a redaction over all of a %i by %i crop covers the whole canvas', (width, height) => {
    const source = { width: 4000, height: 3000 };
    const crop: EditOp = { op: 'crop', left: 100, top: 50, width, height };
    for (const copy of [0.5, 0.27, 1]) {
        const { canvas, filled } = painted(source, copy, [crop, whole(width, height)]);
        expect(filled).toHaveLength(1);
        const [left, top, across, down] = filled[0]!;
        expect([left, top]).toEqual([0, 0]);
        expect(across).toBeCloseTo(canvas.width, 6);
        expect(down).toBeCloseTo(canvas.height, 6);
    }
});

test.each([
    [1, 40_000],
    [40_000, 1],
    [3, 20_000],
])('a %i by %i picture is drawn no larger than its copy', (width, height) => {
    const source = { width, height };
    const copy = 2048 / Math.max(width, height);
    const turned: EditOp = { op: 'rotate', turns: 1 };
    for (const ops of [[], [turned]]) {
        const { canvas } = painted(source, copy, ops);
        expect(Math.max(canvas.width, canvas.height)).toBe(2048);
    }
});
