import { MAKING_ROOM, type RoomWait } from '@hushos/drive/making-room';
import { toast } from '@/components/ui/toast';
import { sessionNow } from '@/lib/account/device-session';
import { toolRunRows } from '@/lib/drive/runs/tool-run-rows';
import { orStopped } from '@/lib/platform/or-stopped';

/*
 * A copy started without a dialog that could show how it goes (Alt-drag, "Save a copy to my files"),
 * as a row in the transfers panel while it works: who wrote each item is checked before the first is
 * made, which may take a while. One that is over in a moment shows none. How it ends is the
 * caller's to say, except when the person stops it: that is said here.
 */
const SHOWN_AFTER_MS = 300;
class CopyStopped extends Error {}

/*
 * Null the moment it is stopped, whatever `work` still waits for; it says no more then, and one request that was on its
 * way may still make something. `work` calls `went` with how many are made, and with 0 right before the first, which
 * throws once it was stopped, and looks at `room.signal` before it makes anything after a wait. `room`: the row says that
 * the drive makes room. `how`: "added" for what goes up as uploads of its own, which may still fail.
 */
export async function copyRun<T>(
    title: string,
    work: (went: (made: number) => void, room: RoomWait) => Promise<T>,
    how: 'copied' | 'added' = 'copied',
): Promise<T | null> {
    const stands = sessionNow();
    const stop = new AbortController();
    let [made, making] = [0, false];
    let row: ReturnType<typeof toolRunRows.add> | null = null;
    const line = () => {
        if (making) return MAKING_ROOM;
        return made ? `${made.toLocaleString('en-US')} ${how}` : 'Starting';
    };
    const timer = setTimeout(() => {
        if (!stands()) return;
        row = toolRunRows.add(
            {
                title,
                cancelQuestion: 'Stop copying?',
                cancelWarning: `What’s ${how} already stays.`,
                phase: 'making',
                line: line(),
                progress: null,
                uploadId: null,
            },
            () => stop.abort(new CopyStopped()),
        );
    }, SHOWN_AFTER_MS);
    const room: RoomWait = {
        signal: stop.signal,
        making(now) {
            making = now;
            row?.update({ line: line() });
        },
    };
    try {
        const went = (now: number) => {
            stop.signal.throwIfAborted();
            made = now;
            row?.update({ line: line() });
        };
        return await orStopped(work(went, room), stop.signal);
    } catch (error) {
        if (!(error instanceof CopyStopped)) throw error;
        if (stands())
            toast.add({
                title: made ? `Stopped. ${made.toLocaleString('en-US')} ${how}` : 'Stopped',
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
