import { describe, expect, test } from 'vitest';
import { boundaryAt, boundaryStart, dropPlace, edgeScroll } from '@/lib/editor/table-place';

/*
 * Where a + or a dragged row or column goes. One off here puts a row or column beside where its
 * line was drawn, in the person's file.
 */

// Three columns: 100, 40 (resized) and 160 wide.
const ends = [100, 140, 300];

describe('the boundary nearest the pointer', () => {
    test.each([
        [-20, 0],
        [0, 0],
        [49, 0],
        [51, 1],
        [119, 1],
        [121, 2],
        [219, 2],
        [221, 3],
        [900, 3],
    ])('%i is at boundary %i', (at, boundary) => expect(boundaryAt(ends, at)).toBe(boundary));

    test('each is where its line is drawn', () =>
        expect([0, 1, 2, 3].map((boundary) => boundaryStart(ends, boundary))).toEqual([
            0, 100, 140, 300,
        ]));
});

describe('a drop', () => {
    // Dropped at either side of itself, a row stays; past itself, the rows it passed have moved up.
    test.each([
        [1, 0, 0],
        [1, 1, null],
        [1, 2, null],
        [1, 3, 2],
        [0, 4, 3],
        [3, 4, null],
        [3, 0, 0],
    ])('row %i dropped at boundary %i is row %s', (from, boundary, to) => {
        expect(dropPlace(from, boundary)).toBe(to);
        // What moving it there gives has it right after the rows that were before the line.
        if (to === null) return;
        const rows = ['a', 'b', 'c', 'd'];
        const moved = [...rows];
        moved.splice(to, 0, ...moved.splice(from, 1));
        const before = rows.slice(0, boundary).filter((row) => row !== rows[from]);
        expect(moved.slice(0, before.length + 1)).toEqual([...before, rows[from]]);
    });
});

test('a drag scrolls toward the edge it nears, and not between them', () => {
    expect(edgeScroll(200, 32, 400)).toBe(0);
    expect(edgeScroll(390, 32, 400)).toBeGreaterThan(0);
    expect(edgeScroll(40, 32, 400)).toBeLessThan(0);
    // Past the edge it is as fast as it gets, not faster the farther out.
    expect(edgeScroll(4000, 32, 400)).toBe(edgeScroll(400, 32, 400));
    expect(edgeScroll(395, 32, 400)).toBeGreaterThan(edgeScroll(370, 32, 400));
});
