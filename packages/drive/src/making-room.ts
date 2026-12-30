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
export type RoomWait = { making: (now: boolean) => void; signal: AbortSignal };
export class RoomWaitEnded extends Error {
    constructor() {
        super('Cancelled.');
        this.name = 'RoomWaitEnded';
    }
}
/* What `send` answers, once there is room for it. Without anybody who waits, a refusal like any other. */
export async function onceRoom<T>(
    wait: RoomWait | undefined,
    send: () => Promise<T>,
    /* Throws where it is not to be sent any more: another account is signed in here by now. */
    still: () => void,
): Promise<T> {
    let waiting = false;
    try {
        for (;;) {
            try {
                return await send();
            } catch (error) {
                const pause = makingRoom(error);
                if (!wait || pause === null) throw error;
                if (!waiting) wait.making((waiting = true));
                await sleep(pause, wait.signal);
                still();
            }
        }
    } finally {
        if (waiting) wait!.making(false);
    }
}
function sleep(ms: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const ended = () => {
            clearTimeout(timer);
            reject(new RoomWaitEnded());
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', ended);
            resolve();
        }, ms);
        if (signal.aborted) return ended();
        signal.addEventListener('abort', ended, { once: true });
    });
}
