import { MAKING_ROOM, RoomWaitEnded, type RoomWait } from '@hushos/drive/making-room';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';

/*
 * A copy started without a dialog that could show how it goes (Alt-drag, "Save a copy to my files"),
 * as a row in the transfers panel while it works: who wrote each item is checked before the first is
 * made, which may take a while. One that is over in a moment shows none. How it ends is the
 * caller's to say, except when the person stops it: that is said here.
 */
const SHOWN_AFTER_MS = 300;
class CopyStopped extends Error {}

/*
 * Null once it was stopped. `work` calls `went` with how many are made, and with 0 right before the first; and `still`
 * wherever something is about to be made after a wait. Both throw once it was stopped. `room`: the row says that the
 * drive makes room, and stopping it ends that wait.
 */
export async function copyRun<T>(
    title: string,
    work: (went: (made: number) => void, still: () => void, room: RoomWait) => Promise<T>,
): Promise<T | null> {
    const stands = sessionNow();
    const stop = new AbortController();
    let [made, making] = [0, false];
    let row: ReturnType<typeof toolRunRows.add> | null = null;
    const line = () => {
        if (making) return MAKING_ROOM;
        return made ? `${made.toLocaleString('en-US')} copied` : 'Starting';
    };
    const timer = setTimeout(() => {
        if (!stands()) return;
        row = toolRunRows.add(
            {
                title,
                cancelQuestion: 'Stop copying?',
                cancelWarning: 'What’s copied already stays.',
                phase: 'making',
                line: line(),
                progress: null,
                uploadId: null,
            },
            () => {
                stop.abort();
                row?.update({ phase: 'stopping', line: 'Stopping' });
            },
        );
    }, SHOWN_AFTER_MS);
    const still = () => {
        if (stop.signal.aborted) throw new CopyStopped();
    };
    const room: RoomWait = {
        signal: stop.signal,
        making(now) {
            making = now;
            if (!stop.signal.aborted) row?.update({ line: line() });
        },
    };
    try {
        const went = (now: number) => {
            made = now;
            still();
            row?.update({ line: line() });
        };
        return await work(went, still, room);
    } catch (error) {
        const ended = error instanceof RoomWaitEnded && stop.signal.aborted;
        if (!ended && !(error instanceof CopyStopped)) throw error;
        if (stands())
            toast.add({
                title: made
                    ? `Stopped after ${made === 1 ? '1 item' : `${made} items`}`
                    : 'Stopped',
            });
        return null;
    } finally {
        clearTimeout(timer);
        if (row) {
            const shown = row as ReturnType<typeof toolRunRows.add>;
            shown.update({ phase: 'done' });
            toolRunRows.remove(shown.id);
        }
    }
}
/* "“a.txt”", or "3 items". */
export const whatIn = (nodes: readonly { name: string }[]) =>
    nodes.length === 1 ? `“${nodes[0]!.name}”` : `${nodes.length} items`;
