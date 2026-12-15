import type { TransfersState, UploadItem } from '@hushos/drive/transfers';

export const NO_UPLOADS: UploadItem[] = [];

/*
 * The uploads into one folder, for its pending rows (lib/drive/pending-rows.ts): a new list only
 * when one is added or taken away, renamed, or moves between under way, done and ended, never as
 * bytes go, so a folder with a thousand files on their way is not drawn again for every part.
 * What is kept for a folder goes as soon as no upload goes into it any more (each finished, then
 * cleared from the panel, or all of them forgotten at a sign-out), whether or not it is on screen.
 */
function phaseOf(item: UploadItem) {
    if (item.status === 'done') return `done ${item.nodeId ?? ''}`;
    return item.status === 'failed' || item.status === 'cancelled' ? 'ended' : 'under way';
}
export function createUploadsInto(
    state: () => TransfersState,
    subscribe: (listener: () => void) => () => void,
) {
    const into = new Map<string, { key: string; items: UploadItem[] }>();
    subscribe(() => {
        if (into.size === 0) return;
        const folders = new Set(state().uploads.map((item) => item.parentId));
        for (const folderId of into.keys()) if (!folders.has(folderId)) into.delete(folderId);
    });
    return {
        of(folderId: string | undefined) {
            if (!folderId) return NO_UPLOADS;
            const items = state().uploads.filter((item) => item.parentId === folderId);
            if (items.length === 0) {
                into.delete(folderId);
                return NO_UPLOADS;
            }
            const key = items
                .map((item) => `${item.id}\u0000${item.name}\u0000${phaseOf(item)}`)
                .join('\u0001');
            const held = into.get(folderId);
            if (held?.key === key) return held.items;
            into.set(folderId, { key, items });
            return items;
        },
        /* How many folders anything is kept for. */
        held: () => into.size,
    };
}
