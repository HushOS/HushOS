import { DriveApiError } from './api';

/*
 * A drive may hold twice its space for a while, most of it earlier versions that are being cleared
 * (docs/version-history-design.md 3). Past that the server lets nothing in until it got further, and says when to ask
 * again: 503 with `retryInSeconds`. That is no refusal and no server in trouble: whatever wanted in waits, for as long
 * as it takes, says so, and asks again with the same size, which is how the server knows what it still makes room for.
 */

/* What an upload or a copy says of itself meanwhile. */
export const MAKING_ROOM = 'Making room';

const LONGEST_MS = 15 * 60_000;
/* How long until it is asked again, or null: `error` says something else. */
export function makingRoom(error: unknown): number | null {
    if (!(error instanceof DriveApiError) || error.status !== 503 || error.line.unanswered)
        return null;
    const seconds = (error.data as { retryInSeconds?: unknown } | undefined)?.retryInSeconds;
    if (typeof seconds !== 'number' || !(seconds > 0)) return null;
    return Math.min(Math.max(seconds * 1000, 1000), LONGEST_MS);
}

/* Somebody who waits with a copy: told when it begins to wait and goes on, and may end that at any moment. */
export type RoomWait = {
    making: (now: boolean) => void;
    signal: AbortSignal;
    /* Before it is sent again: throws where it may not go any more, since it may have waited for hours. */
    still?: () => Promise<void>;
};
/* It is over: cancelled by them, or with their session (`signedOut`), which nobody is told of. */
export class RoomWaitEnded extends Error {
    constructor(readonly signedOut = false) {
        super('Cancelled.');
        this.name = 'RoomWaitEnded';
    }
}
/* Before each file of a copy: Cancel may have been pressed while the one before it was let in. */
export function notCancelled(room: RoomWait | undefined) {
    if (room?.signal.aborted) throw new RoomWaitEnded();
}
/*
 * What `send` answers, once there is room for it. Without anybody who waits, a refusal like any other. `session` ends
 * the wait as well, at once.
 */
export async function onceRoom<T>(
    room: RoomWait | undefined,
    session: AbortSignal,
    send: () => Promise<T>,
): Promise<T> {
    if (!room) return send();
    let waiting = false;
    const goesOn = () => {
        if (waiting && session.aborted) throw new RoomWaitEnded(true);
        notCancelled(room);
    };
    try {
        for (;;) {
            goesOn();
            try {
                return await send();
            } catch (error) {
                const pause = makingRoom(error);
                if (pause === null) throw error;
                if (!waiting) room.making((waiting = true));
                await sleep(pause, AbortSignal.any([room.signal, session]));
                goesOn();
                await room.still?.();
            }
        }
    } catch (error) {
        // What came of a request the session ended under is nobody's to read.
        if (waiting && session.aborted) throw new RoomWaitEnded(true);
        throw error;
    } finally {
        if (waiting) room.making(false);
    }
}
/* That long, or until `ended`. */
function sleep(ms: number, ended: AbortSignal) {
    if (ended.aborted) return;
    return new Promise<void>((resolve) => {
        const over = () => {
            clearTimeout(timer);
            ended.removeEventListener('abort', over);
            resolve();
        };
        const timer = setTimeout(over, ms);
        ended.addEventListener('abort', over);
    });
}
