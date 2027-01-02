import type { LinksSeen } from '@hushos/drive/add-links-client';
import { deviceSession } from '@/lib/account/device-session';

/*
 * The highest version of each family folder's list of links that this browser has read
 * (docs/editable-links-design.md 19): a number per account and folder, only ever raised, so that the
 * server can't hand out an older list for the present one. It goes at sign-out (lib/account/device-data.ts).
 */
const SEEN = 'hushos.links-seen:';

function stored(userId: string, workspaceId: string) {
    const value = Number(localStorage.getItem(`${SEEN}${userId}:${workspaceId}`));
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function linksSeen(account: () => string | null): LinksSeen {
    // Nothing of an account is written once it signed out: the clean-up has been through by then.
    const here = () => (deviceSession.open() ? account() : null);
    return {
        read(workspaceId) {
            try {
                const userId = here();
                return userId ? stored(userId, workspaceId) : 0;
            } catch {
                // No storage: the worker's own count, for as long as it is unlocked.
                return 0;
            }
        },
        raise(workspaceId, version) {
            try {
                const userId = here();
                if (userId && version > stored(userId, workspaceId))
                    localStorage.setItem(`${SEEN}${userId}:${workspaceId}`, String(version));
            } catch {
                // As above.
            }
        },
    };
}
