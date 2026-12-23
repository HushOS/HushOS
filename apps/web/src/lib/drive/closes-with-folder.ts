import type { DriveNode } from '@hushos/drive/client';
import { useEffectEvent, useLayoutEffect } from 'react';
import { folderStands, onSpacesChanged } from '@/lib/drive/drive';

/*
 * What is open over an item (Info, its share sheet, a question about it) closes when the family
 * folder it is in goes from this device: its name, its picture and who can open it are no longer
 * this person's to read. `open`: the items, wherever they are; one's own files and shares never close
 * here (a share's end: useClosesWithShare).
 */
export function useClosesWithFolder(
    open: readonly Pick<DriveNode, 'workspaceId'>[],
    close: () => void,
) {
    const folders = [...new Set(open.map((node) => node.workspaceId))].sort().join();
    const check = useEffectEvent(() => {
        if (!folders.split(',').every(folderStands)) close();
    });
    useLayoutEffect(() => {
        if (!folders) return;
        // Opened a moment after its folder went, by something that waited: it closes at once.
        check();
        return onSpacesChanged(() => check());
    }, [folders]);
}
