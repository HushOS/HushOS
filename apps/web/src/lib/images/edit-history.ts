import { EDIT_MAX_OPERATIONS, editSize, type EditOp, type Size } from './edit-ops';
import { isMark, sameOp, sameOps } from './edit-marks';

/*
 * The image editor's Undo and Redo (docs/editing-design.md, "As built: marks that stay objects"): steps
 * over whole lists of operations, since a change may replace one in the middle of the list (a mark
 * moved, retyped, recoloured) as well as add or remove one. The lists share their operations, so a step
 * costs a list of references. Pure; the phones hold the same rules (ImageEditList, EditList).
 */

/* How many steps Undo goes back: past it the oldest is forgotten. */
export const HISTORY_MAX = 1_000;

export type EditHistory = {
    readonly ops: readonly EditOp[];
    readonly past: readonly (readonly EditOp[])[];
    readonly future: readonly (readonly EditOp[])[];
    /* What the last step was part of, while the next may still join it (a key held down). */
    readonly joins: string | null;
};

export const startHistory: EditHistory = { ops: [], past: [], future: [], joins: null };

/*
 * `ops` as the list from here on: one step, however much changed; nothing when it is the list it was.
 * `joins`: a change of the same name right after another is part of its step (an arrow key held down, a
 * colour stepped through by keyboard), so one Undo takes both back.
 */
export function changeList(
    history: EditHistory,
    ops: readonly EditOp[],
    joins: string | null = null,
): EditHistory {
    if (sameOps(history.ops, ops)) return history;
    const past =
        joins !== null && joins === history.joins
            ? history.past
            : [...history.past, history.ops].slice(-HISTORY_MAX);
    return { ops, past, future: [], joins };
}

export function undoList(history: EditHistory): EditHistory {
    const ops = history.past.at(-1);
    if (!ops) return history;
    return {
        ops,
        past: history.past.slice(0, -1),
        future: [history.ops, ...history.future],
        joins: null,
    };
}

export function redoList(history: EditHistory): EditHistory {
    const [ops, ...future] = history.future;
    if (!ops) return history;
    return { ops, past: [...history.past, history.ops], future, joins: null };
}

/* `ops` with `op` in place of the one at `index`, or without it. */
export const replaced = (ops: readonly EditOp[], index: number, op: EditOp | null) => [
    ...ops.slice(0, index),
    ...(op ? [op] : []),
    ...ops.slice(index + 1),
];

/*
 * The mark still selected after Undo or Redo went from `before` to `after`: the same one, wherever it is in
 * the list now (one was added, removed or moved past others), or changed in its place with all the others as
 * they were. Nothing when that can't be told, as with two alike: whatever is in its place may be another, and
 * Delete would take that away.
 */
export function stillSelected(
    selected: number | null,
    before: readonly EditOp[],
    after: readonly EditOp[],
): number | null {
    const was = selected === null ? undefined : before[selected];
    if (selected === null || !isMark(was)) return null;
    const same = after.flatMap((op, index) => (sameOp(op, was) ? [index] : []));
    if (same.length === 1 && before.filter((op) => sameOp(op, was)).length === 1) return same[0]!;
    const here =
        before.length === after.length &&
        before[selected]?.op === after[selected]?.op &&
        before.every((op, index) => index === selected || sameOp(op, after[index]!));
    return here ? selected : null;
}

/*
 * Whether `ops` may be the list: every operation valid where it now is, and no more of them than an edit
 * holds. Held while editing, so the screen never shows an edit no save would take.
 */
export const listFits = (source: Size, ops: readonly EditOp[]) =>
    ops.length <= EDIT_MAX_OPERATIONS && editSize(source.width, source.height, ops) !== null;
