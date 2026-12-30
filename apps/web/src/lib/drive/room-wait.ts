import { MAKING_ROOM, type RoomWait } from '@hushos/drive/making-room';
import { useEffect, useRef, useState } from 'react';
import { toast } from '@/components/ui/toast';

/*
 * A copy that waits until its drive has room (packages/drive's making-room.ts), as whoever made it is told: a wait
 * ends where it is cancelled, and what was copied by then stays, as after any copy that didn't finish.
 */

/* Without a dialog: a notice that stays for as long as it waits. */
export function roomNotice(cancelled = new AbortController()): RoomWait {
    let shown: string | null = null;
    return {
        signal: cancelled.signal,
        making(now) {
            if (shown) toast.close(shown);
            shown = now
                ? toast.add({
                      type: 'loading',
                      title: MAKING_ROOM,
                      timeout: 0,
                      actionProps: { children: 'Cancel', onClick: () => cancelled.abort() },
                  })
                : null;
        },
    };
}

/* In a dialog: `making` while it waits. The notice takes over where the dialog is closed over it. */
export function useRoomWait() {
    const [making, setMaking] = useState(false);
    const open = useRef(true);
    const last = useRef<{ cancelled: AbortController; notice: RoomWait; waits: boolean }>(null);
    useEffect(() => {
        open.current = true;
        return () => {
            open.current = false;
            if (last.current?.waits) last.current.notice.making(true);
        };
    }, []);
    return {
        making,
        cancel: () => last.current?.cancelled.abort(),
        /* For one copy, right before it begins. */
        begin(): RoomWait {
            const cancelled = new AbortController();
            const copy = { cancelled, notice: roomNotice(cancelled), waits: false };
            last.current = copy;
            return {
                signal: cancelled.signal,
                making(now) {
                    copy.waits = now;
                    if (open.current) setMaking(now);
                    else copy.notice.making(now);
                },
            };
        },
    };
}
