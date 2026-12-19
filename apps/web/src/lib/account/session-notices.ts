import { toast } from '@/components/ui/toast';
import { authClient } from '@/lib/auth/auth-client';

/*
 * A notice names what it is about: a file moved, a person shared with. One still on screen when the
 * account locks or signs out goes with it at once, whoever showed it. The pages that show them call
 * this as they load (components/drive/drive-shell.tsx, routes/s/$token.tsx); once is enough.
 */
let watching = false;
export function closeNoticesWithSession() {
    if (watching) return;
    watching = true;
    authClient.store.subscribe((state, previous) => {
        if (previous.unlockedUserId && state.unlockedUserId !== previous.unlockedUserId)
            toast.close();
    });
}
