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
/* It is over: cancelled by them, or with the client that asked (`closed`): their session's end, or its folder's here. */
export class RoomWaitEnded extends Error {
    constructor(readonly closed = false) {
        super('Cancelled.');
        this.name = 'RoomWaitEnded';
    }
}
/* Before each file of a copy: Cancel may have been pressed while the one before it was let in. */
export function notCancelled(room: RoomWait | undefined) {
    if (room?.signal.aborted) throw new RoomWaitEnded();
}
/*
 * What `send` answers, once there is room for it. Without anybody who waits, a refusal like any other. `client` ends
 * the wait as well, at once.
 */
export async function onceRoom<T>(
    room: RoomWait | undefined,
    client: AbortSignal,
    send: () => Promise<T>,
): Promise<T> {
    if (!room) return send();
    const over = AbortSignal.any([room.signal, client]);
    const ended = new Promise<void>((resolve) => {
        if (over.aborted) resolve();
        over.addEventListener('abort', () => resolve(), { once: true });
    });
    let waiting = false;
    const goesOn = () => {
        if (waiting && client.aborted) throw new RoomWaitEnded(true);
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
                let timer: ReturnType<typeof setTimeout> | undefined;
                const paused = new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, pause);
                });
                await Promise.race([ended, paused]);
                clearTimeout(timer);
                goesOn();
                // It asks the server as well, which may be long in answering.
                await Promise.race([ended, room.still?.()]);
            }
        }
    } catch (error) {
        // What failed once the wait was over is nobody's to read.
        if (waiting) goesOn();
        throw error;
    } finally {
        if (waiting) room.making(false);
    }
}
