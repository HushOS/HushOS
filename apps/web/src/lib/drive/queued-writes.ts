import { KEY_CHANGE_PENDING } from '@hushos/crypto/protocol';
import { toast } from '@/components/ui/toast';
import { clientFor } from '@/lib/drive/drive';

/*
 * Waits until a folder's place takes writes (DriveClient `admitQueued`), for work with no row in the
 * transfers panel to say what it waits for: the folders a drop or a save run makes, the original
 * deleted after a save. More than a moment, and a notice says it, until it goes on or gives up.
 */
export async function placeTakesWrites(workspaceId: string) {
    let notice: string | null = null;
    try {
        await clientFor(workspaceId).admitQueued(workspaceId, (why) => {
            notice = toast.add({
                type: 'loading',
                title:
                    why === KEY_CHANGE_PENDING
                        ? 'Finishing a key change'
                        : 'Catching up with this folder',
                description: 'This goes on by itself in a moment.',
                timeout: 0,
            });
        });
    } finally {
        if (notice !== null) toast.close(notice);
    }
}
