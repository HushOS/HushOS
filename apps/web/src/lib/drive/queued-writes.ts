import { clientFor } from '@/lib/drive/drive';
import { sayWaiting } from '@/lib/drive/wait-notice';

/*
 * Waits until a folder's place takes writes (DriveClient `admitQueued`), for work with no row in the
 * transfers panel to say what it waits for: the folders a drop or a save run makes, the original
 * deleted after a save.
 */
export async function placeTakesWrites(workspaceId: string) {
    await clientFor(workspaceId).admitQueued(workspaceId, sayWaiting);
}
