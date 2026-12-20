import { madeWith, nothingMade, type Made, type MadeItem } from '@hushos/crypto/made';

/* A node as made: new metadata, its one version. */
export const asMade = (id: string, parentId: string, versionId: string | null): MadeItem => ({
    id,
    parentId,
    metadataVersion: 1,
    versionId,
});

/*
 * Whether `top` and all below it, of the `nodes` a stand-in server still has, are what `made` says,
 * in the Trash since it says: packages/db's stillAsMade, for the save runs' tests. Null: the person
 * asked for all of it.
 */
export function stillMade(
    nodes: readonly MadeItem[],
    top: string,
    trashedAt: string | undefined,
    made: (Made & { trashedAt: string }) | null | undefined,
) {
    if (made === null) return true;
    if (!made || made.trashedAt !== trashedAt) return false;
    const below = (id: string): MadeItem[] => [
        ...nodes.filter((node) => node.id === id),
        ...nodes.filter((node) => node.parentId === id).flatMap((node) => below(node.id)),
    ];
    const is = below(top).reduce(madeWith, nothingMade(made.key));
    return is.count === made.count && is.digest === made.digest;
}

/* When a stand-in server put each item in the Trash: every time it does is another time. */
export function trashClock() {
    const times = new Map<string, string>();
    let ticks = 0;
    return {
        at: (id: string) => times.get(id),
        /* `id` goes to the Trash now: told to the request that moved it. */
        moved(id: string, told: Map<string, string>) {
            times.set(id, `trash-${++ticks}`);
            told.set(id, times.get(id)!);
        },
    };
}
