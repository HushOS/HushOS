import type { DriveNode } from '@hushos/drive/client';
import { MAKING_ROOM, RoomWaitEnded, type RoomWait } from '@hushos/drive/making-room';
import { useEffect, useRef, useState } from 'react';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { FOLDER_GONE } from '@/lib/drive/space-registry';

/*
 * A copy that waits until its drive has room (packages/drive's making-room.ts), as whoever made it is told: a wait
 * ends where it is cancelled, and what was copied by then stays, as after any copy that didn't finish.
 */

/* Without a dialog: a notice for as long as it waits. Only Cancel takes it away. */
export function roomNotice(cancelled = new AbortController()): RoomWait {
    // A lock closes every notice (session-notices.ts), and this one stays closed.
    const here = sessionNow();
    let shown: string | null = null;
    const show = () => {
        if (!here()) return;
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
 * What to say of a copy that stopped with `error`: null where that isn't a wait's end, and nothing where Cancel ended it
 * or the session that `here` stands for did. What went in before that (`count`, `of` how many where it is known) is said
 * after Cancel in a notice. A folder that is no longer open here is a failure in the words any other copy has for it.
 */
export function afterWait(
    error: unknown,
    here: () => boolean,
    count: () => { went: number; of: number | null },
    done = 'copied',
): string | null {
    if (!(error instanceof RoomWaitEnded)) return null;
    if (error.closed && !here()) return '';
    const { went, of } = count();
    const said = went > 0 ? `${went}${of === null ? '' : ` of ${of}`} ${done}.` : '';
    if (error.closed) return `${FOLDER_GONE} ${said}`.trim();
    if (said) toast.add({ title: said });
    return '';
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
        /* The dialog is closed: what becomes of its copy is said in a notice. */
        closed: () => !open.current,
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
