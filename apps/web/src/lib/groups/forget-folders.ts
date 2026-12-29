import { forgetTransfers } from '@/lib/drive/transfers/transfers';
import { writePending } from '@/lib/families/family-sharing';
import { forgetCopies } from './forget-copies';

/*
 * What this device keeps of family folders beside the family's own records (store.ts), deleted
 * when the family is wiped from it (sync.ts wipeGroup): uploads waiting or under way with their
 * rows and stashes, the shares ended here that a folder's list still holds, and the copies
 * (forget-copies.ts). The editor's drafts go before any of it (sync.ts finishEnd). Never the marks
 * of a folder's list of shares: they refuse a replayed one if the family comes back. Rejects while
 * any of it is left, so the wipe is tried again.
 */
export async function forgetFolders(userId: string, workspaceIds: readonly string[]) {
    for (const workspaceId of workspaceIds) {
        await forgetTransfers(workspaceId);
        writePending(userId, workspaceId, []);
    }
    await forgetCopies(workspaceIds);
}
