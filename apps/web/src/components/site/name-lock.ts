/*
 * The page's side of name-lock.worker.ts. The worker starts when someone reaches for the demo, and
 * is let go if it fails, so the next try starts a new one.
 */

export type NameLockRequest = { id: number } & ({ name: string } | { envelope: Uint8Array } | {});
export type NameLockAnswer = { id: number } & (
    | { envelope: Uint8Array }
    | { refused: string }
    | { failed: true }
    | { tried: number; seconds?: number }
);

let worker: Worker | undefined;
let last = 0;
const waiting = new Map<number, (answer: NameLockAnswer) => void>();

/* Starts the worker, so the first letter typed doesn't wait for it. */
export function readyNameLock() {
    if (worker) return worker;
    const made = new Worker(new URL('./name-lock.worker.ts', import.meta.url), { type: 'module' });
    const fail = () => {
        made.terminate();
        if (worker === made) worker = undefined;
        for (const [id, tell] of waiting) tell({ id, failed: true });
    };
    made.addEventListener('message', ({ data }: MessageEvent<NameLockAnswer>) =>
        'failed' in data ? fail() : waiting.get(data.id)?.(data),
    );
    made.addEventListener('error', fail);
    return (worker = made);
}

/* Lets the worker go with the page that used it. */
export function dropNameLock() {
    worker?.terminate();
    worker = undefined;
    waiting.clear();
}

function ask<T>(
    request: { name: string } | { envelope: Uint8Array },
    /* The answer to give back, or nothing while more is to come. */
    settled: (answer: NameLockAnswer) => T | undefined,
    id = ++last,
) {
    return new Promise<T>((resolve, reject) => {
        waiting.set(id, (answer) => {
            const result = 'failed' in answer ? undefined : settled(answer);
            if (result === undefined && !('failed' in answer)) return;
            waiting.delete(id);
            if (result === undefined) reject(new Error('The name lock failed.'));
            else resolve(result);
        });
        readyNameLock().postMessage({ id, ...request } satisfies NameLockRequest);
    });
}

/* What our server would hold of the name, or why the app refuses it. Anything else that goes wrong rejects. */
export const lockName = (name: string) =>
    ask({ name }, (answer) => ('envelope' in answer || 'refused' in answer ? answer : undefined));

/* Tries random keys on the envelope for five seconds, telling `onCount` how many as it goes. */
export function guessKeys(
    envelope: Uint8Array,
    { signal, onCount }: { signal: AbortSignal; onCount: (tried: number) => void },
) {
    const id = ++last;
    // Anything newer stops the guess, and nothing is asked of the worker by this.
    signal.addEventListener('abort', () => worker?.postMessage({ id: ++last }), { once: true });
    return ask(
        { envelope },
        (answer) => {
            if (!('tried' in answer)) return;
            if (answer.seconds !== undefined)
                return { tried: answer.tried, seconds: answer.seconds };
            onCount(answer.tried);
        },
        id,
    );
}
