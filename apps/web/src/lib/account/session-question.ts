import { useEffectEvent, useLayoutEffect, useState } from 'react';
import { deviceSession, sessionNow } from '@/lib/account/device-session';
import { authClient } from '@/lib/auth/auth-client';

/*
 * A question about deleting belongs to the session it was asked in: a lock, a sign-out or another account ends it
 * (`end`), and what it returns, whether that session still stands, holds for everything done after the yes. So an
 * answer never reaches a drive that was opened since.
 */
export function useSessionQuestion(open: boolean, end: () => void) {
    const [asked, setAsked] = useState<{ open: boolean; stands: () => boolean }>({
        open: false,
        stands: () => false,
    });
    if (asked.open !== open) setAsked({ open, stands: open ? sessionNow() : asked.stands });
    const { stands } = asked;
    const look = useEffectEvent(() => {
        if (!stands()) end();
    });
    useLayoutEffect(() => {
        if (!open) return;
        // It may have ended before this listened, or been asked while locked.
        look();
        const stop = [
            authClient.store.subscribe(() => look()),
            deviceSession.onSignedOut(() => look()),
        ];
        return () => stop.forEach((each) => each());
    }, [open]);
    return stands;
}
