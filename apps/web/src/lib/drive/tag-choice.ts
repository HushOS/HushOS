import { assign, tagsOf, type TagRegistry } from '@hushos/drive/client';

/*
 * What the person did in the tag dialog: each tag they checked (`on`) or cleared (`off`),
 * nothing else. A family's list changes under the dialog as other members tag things, so a save
 * applies only these to the list as it is now, never a snapshot of every box: an assignment
 * someone else made meanwhile, to a tag left alone here, stays.
 */
export type TagChoice = Record<string, 'on' | 'off'>;

export function applyTagChoice(registry: TagRegistry, nodeIds: string[], choice: TagChoice) {
    let next = registry;
    for (const nodeId of nodeIds) {
        const had = tagsOf(next, nodeId);
        const kept = had.filter((tagId) => choice[tagId] !== 'off');
        const added = Object.entries(choice)
            .filter(([tagId, set]) => set === 'on' && !kept.includes(tagId))
            .filter(([tagId]) => next.tags.some((tag) => tag.id === tagId))
            .map(([tagId]) => tagId);
        if (added.length === 0 && kept.length === had.length) continue;
        next = assign(next, nodeId, [...kept, ...added]);
    }
    return next;
}
