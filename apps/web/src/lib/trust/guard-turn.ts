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

/* Past this, a write is refused as merely late (GUARD_LATE): the store is not answering. */
export const GUARD_WAIT_MS = 10_000;

/* Nothing says this device is full, so not in the worker's words (GUARD_NOT_KEPT). */
export const GUARD_LATE = 'This family is still being checked. Try again in a moment.';

/* Checks between their commit and their guard, by family, and how many ever ended, of any. */
const under = new Map<string, number>();
let ended = 0;
const waiting = new Set<() => void>();

/* A check of a family about to commit: called right before the worker is asked, and what it returns once the guard is stored or was not. */
export function guardTurn(groupId: string) {
    let over = false;
    under.set(groupId, (under.get(groupId) ?? 0) + 1);
    return () => {
        if (over) return;
        over = true;
        const left = under.get(groupId)! - 1;
        if (left > 0) under.set(groupId, left);
        else under.delete(groupId);
        ended++;
        for (const wake of waiting) wake();
    };
}

/* Resolves when a turn ends, whichever family's, or after `ms`. */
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

/*
 * No check of the family is between its commit and its guard, or they took too long: a write into
 * it asked for now is not refused for one. At once for no family (one's own files, a share).
 */
export async function guardsKept(groupId: string | null) {
    if (groupId === null) return;
    const deadline = Date.now() + GUARD_WAIT_MS;
    while (under.has(groupId) && Date.now() < deadline) await nextEnd(deadline - Date.now());
}

/*
 * `ask` (one call of the worker), asked again when it was refused only for a guard on its way.
 * The worker refuses before it does anything, so nothing is done twice. `session` tells one
 * unlock from the next: what was asked in one is never asked in another.
 *
 * The same input is sent again, so no write the worker guards may move its buffers to it
 * (`transfer`): they are empty after the first try, and a post that fails locks the account. Those
 * that move them today (an upload's bytes attached, appended and hashed) name no workspace, and
 * none is refused for a guard. `once` holds that whatever comes: such a call is never sent twice.
 */
export async function pastGuard<T>(
    ask: () => Promise<T>,
    session: () => unknown,
    { once = false }: { once?: boolean } = {},
): Promise<T> {
    if (once) return ask();
    const deadline = Date.now() + GUARD_WAIT_MS;
    const began = session();
    for (;;) {
        const before = ended;
        try {
            return await ask();
        } catch (error) {
            if (!(error instanceof Error) || error.message !== GUARD_NOT_KEPT) throw error;
            // Neither on its way nor stored since this was asked: it could not be stored.
            if (under.size === 0 && ended === before) throw error;
            // Asked again as each check ends: another family's, still storing, holds up nothing here.
            if (ended === before) await nextEnd(deadline - Date.now());
            if (session() !== began) throw error;
            if (Date.now() >= deadline) throw new Error(GUARD_LATE);
        }
    }
}
