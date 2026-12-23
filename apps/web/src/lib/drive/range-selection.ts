/*
 * What is selected in a list that is picked from by range (docs/photos-design.md 4.4): by dragging over
 * it, by Shift, or from a menu. Kept by id, so what arrives or leaves meanwhile, above or below, changes
 * neither what was picked nor where a range begins. Plain values, for any list that can say its order.
 */
export type RangeSelection = {
    picked: ReadonlySet<string>;
    /* The one last pressed: a range runs from it. */
    anchor: string | null;
    /* What was picked beside the range from `anchor`: it stays as it was when the range goes back. */
    rest: ReadonlySet<string>;
};
/* A list's order. `indexOf` is -1 for what isn't in it. */
export type Order = {
    count: number;
    idAt: (index: number) => string;
    indexOf: (id: string) => number;
};

const NONE: ReadonlySet<string> = new Set();
export const NOTHING_PICKED: RangeSelection = { picked: NONE, anchor: null, rest: NONE };

/* One added, or taken out again; the next range begins at it. */
export function toggle({ picked }: RangeSelection, id: string): RangeSelection {
    const next = new Set(picked);
    if (!next.delete(id)) next.add(id);
    return { picked: next, anchor: id, rest: next };
}
/* The next range begins at `id`, beside all that is picked now. Nothing is picked by it yet. */
export const beginAt = ({ picked }: RangeSelection, id: string): RangeSelection => ({
    picked,
    anchor: id,
    rest: picked,
});
/*
 * The range from where it began up to `id`, both in it, however far it reached before. Where nothing was
 * pressed yet, or that has left the list, it begins at `id`.
 */
export function rangeTo(now: RangeSelection, id: string, order: Order): RangeSelection {
    const to = order.indexOf(id);
    if (to < 0) return now;
    const at = now.anchor === null ? -1 : order.indexOf(now.anchor);
    const { rest, anchor } = at < 0 ? beginAt(now, id) : now;
    const from = at < 0 ? to : at;
    const picked = new Set(rest);
    for (let index = Math.min(from, to); index <= Math.max(from, to); index++)
        picked.add(order.idAt(index));
    return { picked, anchor, rest };
}
/* All of `ids` picked, or none of them; the rest stays, and so does where a range begins. */
export function setAll(
    { picked, anchor }: RangeSelection,
    ids: Iterable<string>,
    on: boolean,
): RangeSelection {
    const next = new Set(picked);
    for (const id of ids)
        if (on) next.add(id);
        else next.delete(id);
    return { picked: next, anchor, rest: next };
}
