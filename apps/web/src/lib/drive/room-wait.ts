import type { DriveNode } from '@hushos/drive/client';
import { MAKING_ROOM, RoomWaitEnded, type RoomWait } from '@hushos/drive/making-room';
import { useEffect, useRef, useState } from 'react';
import { toast } from '@/components/ui/toast';

/*
 * A copy that waits until its drive has room (packages/drive's making-room.ts), as whoever made it is told: a wait
 * ends where it is cancelled, and what was copied by then stays, as after any copy that didn't finish.
 */

/* Without a dialog: a notice for as long as it waits. Only Cancel takes it away. */
export function roomNotice(cancelled = new AbortController()): RoomWait {
    let shown: string | null = null;
    const show = () => {
        shown = toast.add({
            type: 'loading',
            title: MAKING_ROOM,
            timeout: 0,
            data: { stays: true },
            // Swiped away, or by Escape.
            onClose: () => shown && show(),
            actionProps: { children: 'Cancel', onClick: () => cancelled.abort() },
        });
    };
    return {
        signal: cancelled.signal,
        making(now) {
            const before = shown;
            shown = null;
            if (before) toast.close(before);
            if (now) show();
        },
    };
}

/*
 * Whether `error` says no more than that the wait ended. What went in before Cancel is said, `of` how many where that
 * is known.
 */
export function endedWait(
    error: unknown,
    { went, of, done = 'copied' }: { went: number; of: number | null; done?: string },
): boolean {
    if (!(error instanceof RoomWaitEnded)) return false;
    if (went > 0 && !error.signedOut)
        toast.add({ title: `${went}${of === null ? '' : ` of ${of}`} ${done}.` });
    return true;
}
/* How many a copy of these makes: a folder's files are only counted as it is copied. */
export const copiesOf = (nodes: readonly DriveNode[]) =>
    nodes.every(({ kind }) => kind === 'file') ? nodes.length : null;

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
