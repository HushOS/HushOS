/*
 * People below one another, as the operators' tree and an affiliate's own page have them: who is
 * above whom, and the rows they are drawn in.
 */

export type InTree = { id: string; parentId: string | null };

/* Whoever is above one, the nearest first. */
export function chainAbove<T extends InTree>(one: InTree, all: T[]) {
    const above: T[] = [];
    for (let id = one.parentId; id; id = above.at(-1)!.parentId) {
        const next = all.find((other) => other.id === id);
        if (!next || above.includes(next)) break;
        above.push(next);
    }
    return above;
}

/* Everybody below one, at any depth, removed ones too. */
export const allBelow = <T extends InTree>(one: InTree, all: T[]) =>
    all.filter((other) => chainAbove(other, all).some(({ id }) => id === one.id));

export type TreeRow<T extends InTree = InTree> = {
    affiliate: T;
    depth: number;
    /* For each level down to theirs: whether somebody comes after them, or after the one above there. */
    more: boolean[];
    /* How many are below, at any depth, and whether they follow. */
    below: number;
    open: boolean;
};

/*
 * The rows of a tree, each followed by those below unless their branch is closed. Somebody whose
 * place above isn't shown comes under the nearest one that is, or at the top.
 */
export function treeRows<T extends InTree>(
    all: T[],
    shown: (one: T) => boolean = () => true,
    isOpen: (id: string) => boolean = () => true,
) {
    const under = new Map<string | null, T[]>();
    for (const one of all.filter(shown)) {
        const above = chainAbove(one, all).find(shown)?.id ?? null;
        under.set(above, [...(under.get(above) ?? []), one]);
    }
    const count = (id: string): number =>
        (under.get(id) ?? []).reduce((sum, one) => sum + 1 + count(one.id), 0);
    const rows: TreeRow<T>[] = [];
    const add = (above: string | null, before: boolean[]) => {
        const here = under.get(above) ?? [];
        for (const [index, affiliate] of here.entries()) {
            const more = above === null ? [] : [...before, index < here.length - 1];
            const open = isOpen(affiliate.id);
            rows.push({ affiliate, depth: more.length, more, below: count(affiliate.id), open });
            if (open) add(affiliate.id, more);
        }
    };
    add(null, []);
    return rows;
}
