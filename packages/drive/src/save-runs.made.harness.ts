import { madeWith, type Made, type MadeItem } from '@hushos/crypto/made';

/* A node as made: new metadata, its one version. */
export const asMade = (id: string, parentId: string, versionId: string | null): MadeItem => ({
    id,
    parentId,
    metadataVersion: 1,
    versionId,
});

/*
 * Whether `top` and all below it, of the `nodes` a stand-in server still has, are what `made` says:
 * packages/db's stillAsMade, for the save runs' tests. Null: the person asked for all of it.
 */
export function stillMade(nodes: readonly MadeItem[], top: string, made: Made | null | undefined) {
    if (made === null) return true;
    const below = (id: string): MadeItem[] => [
        ...nodes.filter((node) => node.id === id),
        ...nodes.filter((node) => node.parentId === id).flatMap((node) => below(node.id)),
    ];
    const is = below(top).reduce<Made | undefined>(madeWith, undefined);
    return is !== undefined && is.count === made?.count && is.digest === made.digest;
}
