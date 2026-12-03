// @vitest-environment node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    changeList,
    HISTORY_MAX,
    redoList,
    replaced,
    startHistory,
    stillSelected,
    undoList,
} from './edit-history';
import {
    backward,
    copyMark,
    dragMark,
    hidesMore,
    mapped,
    markName,
    markPlace,
    markPress,
    markShape,
    markSizes,
    markUnder,
    nudgeMark,
    sameOp,
    sameOps,
    type MarkGrab,
    type MarkHandle,
    type MarkOrder,
    type MarkReach,
    type TextInk,
    reorderMark,
    turnMark,
} from './edit-marks';
import { editSize, heldText, type Annotation, type EditOp } from './edit-ops';

/*
 * Marks as objects and Undo over whole lists: what a person moving, stretching and recolouring things
 * on a photo would notice. e2e/fixtures/images/edit/marks.json, its outcomes stated by hand in
 * marks.py, holds this and the core's image_marks.rs to one table.
 */

type Row = { name: string; width: number; height: number; ops: EditOp[]; index: number };
type Table = {
    maps: (Row & { points: [number, number][]; out: [number, number][] })[];
    names: { op: EditOp; out: string | null }[];
    sizes: { kind: Annotation['op']; width: number; height: number; out: number[] }[];
    unders: (Row & { at: [number, number]; slop: number; widths: number[]; out: number | null })[];
    presses: (Row & {
        selected: number | null;
        drawing: boolean;
        at: [number, number];
        near: MarkReach;
        widths: number[];
        out: MarkGrab | null;
    })[];
    drags: (Row & {
        handle: MarkHandle;
        from: [number, number];
        to: [number, number];
        textWidth: number;
        unit: number;
        stepped: boolean;
        out: EditOp | null;
    })[];
    nudges: (Row & { dx: number; dy: number; textWidth: number; out: EditOp })[];
    copies: (Row & { by: number; textWidth: number; out: EditOp })[];
    turns: (Row & { by: number; textWidth: number; out: EditOp | null })[];
    orders: (Row & { order: MarkOrder; out: { ops: EditOp[]; index: number } | null })[];
    texts: { before?: string; typed: string; out: string }[];
    hides: {
        name: string;
        width: number;
        height: number;
        saved: EditOp[];
        now: EditOp[];
        inks: Record<'saved' | 'now', ([number, number, number, number] | null)[]>;
        out: boolean;
    }[];
};
const marks = JSON.parse(
    readFileSync(join(__dirname, '../../../../../e2e/fixtures/images/edit/marks.json'), 'utf8'),
) as Table;

const size = ({ width, height }: { width: number; height: number }) => ({ width, height });
const spot = ([x, y]: [number, number]) => ({ x, y });
/* Each row's texts are as wide as it says. */
const widths = (row: { ops: EditOp[]; widths: number[] }) => (op: EditOp) =>
    row.widths[row.ops.indexOf(op)] ?? 0;

describe('the shared table (the core holds the same: image_marks.rs)', () => {
    it('carries a mark to the picture and a press back to it', () => {
        expect(marks.maps.length).toBeGreaterThanOrEqual(8);
        for (const row of marks.maps) {
            const { map } = markPlace(size(row), row.ops, 0)!;
            row.points.forEach(([x, y], i) => {
                const [outX, outY] = row.out[i]!;
                const there = mapped(map, x, y);
                expect(there.x).toBeCloseTo(outX, 6);
                expect(there.y).toBeCloseTo(outY, 6);
                const back = mapped(backward(map), outX, outY);
                expect(back.x).toBeCloseTo(x, 6);
                expect(back.y).toBeCloseTo(y, 6);
            });
        }
    });

    it('names each mark and offers its sizes', () => {
        for (const row of marks.names) expect(markName(row.op)).toBe(row.out);
        for (const row of marks.sizes)
            expect([...markSizes(row.kind, size(row))], JSON.stringify(row)).toEqual(row.out);
    });

    describe('finds what is under a point', () => {
        for (const row of marks.unders)
            it(row.name, () =>
                expect(markUnder(size(row), row.ops, spot(row.at), row.slop, widths(row))).toBe(
                    row.out,
                ),
            );
    });

    describe('takes hold of what a press means', () => {
        for (const row of marks.presses)
            it(row.name, () =>
                expect(
                    markPress(
                        size(row),
                        row.ops,
                        row.selected,
                        row.drawing,
                        spot(row.at),
                        row.near,
                        widths(row),
                    ),
                ).toEqual(row.out),
            );
    });

    describe('makes of a drag, an arrow key and a copy', () => {
        for (const row of marks.drags)
            it(row.name, () =>
                expect(
                    dragMark(
                        size(row),
                        row.ops,
                        0,
                        row.handle,
                        spot(row.from),
                        spot(row.to),
                        () => row.textWidth,
                        row.unit,
                        row.stepped,
                    ),
                ).toEqual(row.out),
            );
        for (const row of marks.nudges)
            it(`an arrow key: ${row.name}`, () =>
                expect(
                    nudgeMark(size(row), row.ops, 0, row.dx, row.dy, () => row.textWidth),
                ).toEqual(row.out));
        for (const row of marks.copies)
            it(`a copy: ${row.name}`, () =>
                expect(copyMark(size(row), row.ops, 0, row.by, () => row.textWidth)).toEqual(
                    row.out,
                ));
    });

    describe('turns by the keys, and goes over and under the others', () => {
        for (const row of marks.turns)
            it(row.name, () =>
                expect(turnMark(size(row), row.ops, 0, row.by, () => row.textWidth)).toEqual(
                    row.out,
                ),
            );
        for (const row of marks.orders)
            it(row.name, () =>
                expect(reorderMark(size(row), row.ops, row.index, row.order)).toEqual(row.out),
            );
    });

    it('holds what is typed or pasted as lines of text', () => {
        for (const row of marks.texts) expect(heldText(row.before ?? '', row.typed)).toBe(row.out);
    });

    describe('asks about a save that hides more than the last one did, and no other', () => {
        for (const row of marks.hides)
            it(row.name, () => {
                const ink: TextInk = (op) => {
                    const list = row.now.includes(op) ? 'now' : 'saved';
                    const told = row.inks[list][row[list].indexOf(op)];
                    if (!told) return null;
                    const [left, top, right, bottom] = told;
                    return { left, top, right, bottom };
                };
                expect(hidesMore(size(row), row.saved, row.now, ink)).toBe(row.out);
            });
    });
});

describe('the save’s question over a long list', () => {
    it('compares each mark once with each redaction over it', () => {
        // Every mark has moved and none is under a redaction: as much as there is to look at.
        const list = (by: number): EditOp[] => [
            { op: 'rotate', turns: 1 },
            ...Array.from({ length: 599 }, (_, i): EditOp => {
                const x = (i * 7) % 900;
                return {
                    op: 'arrow',
                    x1: x,
                    y1: by,
                    x2: x + 20,
                    y2: by + 10,
                    colour: 0,
                    stroke: 2,
                };
            }),
            ...Array.from({ length: 400 }, (_, i): EditOp => ({
                op: 'redact',
                left: (i % 40) * 20,
                top: 500 + Math.floor(i / 40) * 20,
                width: 10,
                height: 10,
                colour: 0,
            })),
        ];
        const work = { steps: 0 };
        const source = { width: 1000, height: 1000 };
        expect(hidesMore(source, list(0), list(1), () => null, work)).toBe(false);
        expect(work.steps).toBeGreaterThanOrEqual(599 * 400);
        expect(work.steps).toBeLessThan(250_000);
    });
});

describe('whether two operations are the same', () => {
    const every: EditOp[] = [
        { op: 'crop', left: 1, top: 2, width: 30, height: 40 },
        { op: 'rotate', turns: 1 },
        { op: 'flip', direction: 'horizontal' },
        { op: 'resize', width: 30, height: 40 },
        { op: 'redact', left: 1, top: 2, width: 3, height: 4, colour: 5 },
        { op: 'arrow', x1: 1, y1: 2, x2: 3, y2: 4, colour: 5, stroke: 6 },
        { op: 'box', left: 1, top: 2, width: 3, height: 4, colour: 5, stroke: 6, angle: 7 },
        {
            op: 'highlight',
            points: [
                [1, 2],
                [3, 4],
            ],
            colour: 5,
            stroke: 6,
            angle: 7,
        },
        { op: 'text', x: 1, y: 2, text: 'a', colour: 5, size: 6, angle: 7, mirrored: false },
    ];
    /* Another value in the same field. */
    const other = (value: unknown) => {
        if (typeof value === 'number') return value + 1;
        if (typeof value === 'boolean') return !value;
        if (typeof value === 'string') return value === 'horizontal' ? 'vertical' : `${value}b`;
        return [
            [1, 2],
            [3, 5],
        ];
    };

    it('is every field of every kind: a change of any one alone is a step of Undo', () => {
        let fields = 0;
        for (const op of every) {
            expect(sameOp(op, structuredClone(op))).toBe(true);
            for (const field of Object.keys(op).filter((name) => name !== 'op')) {
                const changed = {
                    ...op,
                    [field]: other((op as Record<string, unknown>)[field]),
                } as EditOp;
                const history = changeList(startHistory, [op]);
                expect(changeList(history, [changed]), `${op.op}.${field}`).not.toBe(history);
                fields++;
            }
        }
        expect(fields).toBe(37);
        const line = every[7] as Extract<EditOp, { op: 'highlight' }>;
        expect(sameOp(line, { ...line, points: [[1, 2]] })).toBe(false);
        expect(sameOp(line, { ...line, points: [...line.points, [5, 6]] })).toBe(false);
    });
});

describe('a drag, whatever it is', () => {
    it('leaves a list a save takes', () => {
        const ends = [-500, 0, 0.4, 31.7, 64, 96, 9000];
        let made = 0;
        for (const row of marks.drags)
            for (const handle of ['move', 'north-west', 'south', 'end', 'rotate'] as const)
                for (const x of ends)
                    for (const y of ends) {
                        const op = dragMark(
                            size(row),
                            row.ops,
                            0,
                            handle,
                            { x: 20, y: 20 },
                            { x, y },
                            () => 30,
                            1,
                        );
                        if (!op) continue;
                        made++;
                        expect(
                            editSize(row.width, row.height, [op, ...row.ops.slice(1)]),
                        ).not.toBeNull();
                    }
        expect(made).toBeGreaterThan(1_000);
    });

    it('puts its handles where the mark is after a crop and a turn', () => {
        const ops: EditOp[] = [
            { op: 'box', left: 20, top: 20, width: 30, height: 20, colour: 0, stroke: 2, angle: 0 },
            { op: 'crop', left: 10, top: 10, width: 60, height: 50 },
            { op: 'rotate', turns: 1 },
        ];
        const near = { slop: 2, reach: 4, arm: 0 };
        const shape = markShape({ width: 96, height: 64 }, ops, 0, () => 0, near)!;
        // (20, 20) is (10, 10) in the crop, and (50 - 10, 10) once turned: the top right on screen.
        expect(shape.outline[0]).toEqual({ x: 40, y: 10 });
        expect(shape.handles.find(({ handle }) => handle === 'east')).toEqual({
            handle: 'east',
            x: 30,
            y: 40,
        });
    });
});

describe('Undo and Redo, over whole lists', () => {
    const box = (left: number): EditOp => ({
        op: 'box',
        left,
        top: 0,
        width: 9,
        height: 9,
        colour: 0,
        stroke: 2,
        angle: 0,
    });
    const turn: EditOp = { op: 'rotate', turns: 1 };

    it('takes back a change in the middle of the list in one step, and gives it again', () => {
        let history = changeList(startHistory, [box(1)]);
        history = changeList(history, [box(1), turn]);
        history = changeList(history, replaced(history.ops, 0, box(30)));
        expect(history.ops).toEqual([box(30), turn]);
        history = undoList(history);
        expect(history.ops).toEqual([box(1), turn]);
        expect(redoList(history).ops).toEqual([box(30), turn]);
        // A change after Undo: what was undone is gone.
        const changed = changeList(history, replaced(history.ops, 0, null));
        expect(changed.ops).toEqual([turn]);
        expect(redoList(changed)).toBe(changed);
        expect(undoList(undoList(undoList(undoList(changed)))).ops).toEqual([]);
    });

    it('makes one step of a key held down, and two of two presses', () => {
        let history = changeList(startHistory, [box(1)]);
        for (const left of [2, 3, 4]) history = changeList(history, [box(left)], 'nudge 1');
        expect(undoList(history).ops).toEqual([box(1)]);
        history = changeList(history, [box(5)], 'nudge 2');
        expect(undoList(history).ops).toEqual([box(4)]);
        // Undone in between, the next one is a step of its own.
        const undone = undoList(history);
        expect(undoList(changeList(undone, [box(9)], 'nudge 2')).ops).toEqual([box(4)]);
    });

    it('makes no step of a change that changed nothing, so what is saved stays saved', () => {
        const history = changeList(startHistory, [box(1)]);
        expect(changeList(history, [box(1)])).toBe(history);
        expect(sameOps([box(1), turn], [box(1), turn])).toBe(true);
        // As long as the saved list, and not it.
        expect(sameOps([box(1), turn], [box(2), turn])).toBe(false);
    });

    it('forgets only its oldest steps', () => {
        let history = startHistory;
        for (let left = 0; left <= HISTORY_MAX; left++) history = changeList(history, [box(left)]);
        for (let step = 0; step < HISTORY_MAX; step++) history = undoList(history);
        expect(history.ops).toEqual([box(0)]);
        expect(undoList(history)).toBe(history);
    });

    it('follows the selected mark through a new order, a copy and one taken away', () => {
        const [a, b] = [box(1), box(2)];
        // A brought over B, selected at 1, then Undo: A is at 0, and Delete must not take B.
        expect(stillSelected(1, [b, a], [a, b])).toBe(0);
        expect(stillSelected(0, [a, b], [b, a])).toBe(1);
        // A copy undone under it, one deleted before it brought back.
        expect(stillSelected(0, [a, b], [a])).toBe(0);
        expect(stillSelected(0, [b], [a, b])).toBe(1);
        // Two alike: which is which can't be told, unless all the others are where they were.
        expect(stillSelected(1, [b, a, a], [a, b, a])).toBeNull();
        expect(stillSelected(1, [b, a, a], [b, box(5), a])).toBe(1);
        // Its place holds another, and it is nowhere.
        expect(stillSelected(0, [a, b], [box(7), box(8)])).toBeNull();
        expect(stillSelected(0, [turn, a], [turn, b])).toBeNull();
    });

    it('keeps the mark it changed selected, and lets go when another may be in its place', () => {
        expect(stillSelected(0, [box(1), turn], [box(2), turn])).toBe(0);
        expect(stillSelected(0, [box(1), box(2)], [box(2)])).toBeNull();
        expect(stillSelected(1, [box(1)], [box(1), box(2)])).toBeNull();
        expect(stillSelected(null, [box(1)], [box(2)])).toBeNull();
    });
});
