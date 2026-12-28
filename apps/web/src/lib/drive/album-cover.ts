import { chosenCover, withCover } from '@hushos/drive/album';
import type { DriveNode } from '@hushos/drive/client';
import { clientFor } from '@/lib/drive/drive';
import { onAccountTransferEvent } from '@/lib/drive/transfers/account-events';

/*
 * An album that is copied into another drive, photo by photo: each photo has a new id there, so the cover
 * that was chosen is chosen again once its photo has landed. Kept in this tab only: after a reload the
 * newest photo is on the front, as with any cover that isn't there.
 */

/* What the folder made for `album` says: all but the photo on its front, which isn't there yet. */
export const attributesFor = ({ metadata }: DriveNode) =>
    metadata?.attributes && withCover(metadata.attributes, null);

/* `photo`, of the album `from`, goes up into `made` as this upload. */
export function coverOnceUp(from: DriveNode, made: DriveNode, photo: DriveNode, upload: string) {
    if (chosenCover(from) !== photo.id) return;
    const stop = onAccountTransferEvent(({ type, item }) => {
        if (item.id !== upload) return;
        if (type === 'cancelled' || type === 'lost') stop();
        if (type !== 'done') return;
        stop();
        // The album is whole without it, and one somebody chose for it meanwhile stays.
        if (item.nodeId)
            void clientFor(made.workspaceId)
                .chooseCover(made, item.nodeId, { unlessChosen: true })
                .catch(() => undefined);
    });
}
