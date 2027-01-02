import type { LateCancel, LateCancelStore } from '@hushos/drive/late-cancels';
import { deviceSession } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';

/*
 * Uploads that were cancelled while nobody answered (@hushos/drive/late-cancels), until the server has heard of it.
 *
 * `hushos.upload-cancels:<userId>`: their random ids and their drive's, nothing of the files. In the clear while locked,
 * and deleted at sign-out (lib/account/device-data.ts), which sends them once more first.
 */
const KEY = 'hushos.upload-cancels:';
/* The oldest go first: an upload whose parts aren't all there ends by itself. */
const MOST = 1_000;

function account() {
    const userId = authClient.store.getState().unlockedUserId;
    if (!userId || !deviceSession.open()) throw new Error('Unlock your account first.');
    return userId;
}
/* Read afresh each time: another tab writes here too. */
function list(): LateCancel[] {
    const stored = localStorage.getItem(KEY + account());
    try {
        return JSON.parse(stored ?? '[]') as LateCancel[];
    } catch {
        return [];
    }
}
function write(next: LateCancel[]) {
    if (next.length) localStorage.setItem(KEY + account(), JSON.stringify(next));
    else localStorage.removeItem(KEY + account());
}
const others = (of: LateCancel) => list().filter(({ uploadId }) => uploadId !== of.uploadId);

export const lateCancels: LateCancelStore = {
    list,
    add: ({ workspaceId, uploadId }) =>
        write([...others({ workspaceId, uploadId }).slice(1 - MOST), { workspaceId, uploadId }]),
    drop: (cancel) => write(others(cancel)),
};
