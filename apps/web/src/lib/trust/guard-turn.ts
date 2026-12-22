import { GUARD_NOT_KEPT } from '@hushos/crypto/protocol';

/*
 * Writes into a family wait while this device stores what it just accepted of it
 * (docs/optional-verification.md 2.8). The worker commits the member list, then refuses every
 * write under it until it hears the family guard is stored. That takes a moment, on every check
 * that found something new (someone joined or left, a folder made, keys replaced), and it is no
 * failure: an upload or a rename that lands in that moment waits for it and is asked again. Only
 * a guard that could not be stored is an error, and the write then says so.
 *
 * Kept apart from the families layer, which the auth client may not load.
 */

/* Past this, a write is refused as the worker refused it: the store is not answering. */
export const GUARD_WAIT_MS = 10_000;

let under = 0;
let ended = 0;
const waiting = new Set<() => void>();

/* A check about to commit: called right before the worker is asked, and what it returns once the guard is stored or was not. */
export function guardTurn() {
    let over = false;
    under++;
    return () => {
        if (over) return;
        over = true;
        under--;
        ended++;
        for (const wake of waiting) wake();
    };
}

/* Resolves when a turn ends, or after `ms`. */
function nextEnd(ms: number) {
    return new Promise<void>((resolve) => {
        const done = () => {
            clearTimeout(timer);
            waiting.delete(done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        waiting.add(done);
    });
}

/* No check is between its commit and its guard, or they took too long: what is asked for now is not refused for one. */
export async function guardsKept() {
    const deadline = Date.now() + GUARD_WAIT_MS;
    while (under > 0 && Date.now() < deadline) await nextEnd(deadline - Date.now());
}

/*
 * `ask` (one call of the worker), asked again when it was refused only for a guard on its way.
 * The worker refuses before it does anything, so nothing is done twice. `session` tells one
 * unlock from the next: what was asked in one is never asked in another.
 */
export async function pastGuard<T>(ask: () => Promise<T>, session: () => unknown): Promise<T> {
    const deadline = Date.now() + GUARD_WAIT_MS;
    const began = session();
    for (;;) {
        const before = ended;
        try {
            return await ask();
        } catch (error) {
            if (!(error instanceof Error) || error.message !== GUARD_NOT_KEPT) throw error;
            // Neither on its way nor stored since this was asked: it could not be stored.
            if (under === 0 && ended === before) throw error;
            if (ended === before) await guardsKept();
            if (Date.now() >= deadline || session() !== began) throw error;
        }
    }
}
