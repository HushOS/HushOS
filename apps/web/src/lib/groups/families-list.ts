import type { GroupSummary } from './api';

/*
 * The account's newest list of families (route 2), whoever asked for it: a page, the sidebar or the
 * app-wide pass, which reads it for itself on any screen. With the time it was asked, not answered: what
 * it says was so then. Which of two is the newer goes by a count, never by the clock, which has one time
 * for two reads in a tick and can be set back. Everybody who asks does it through `listed`; whoever goes
 * by the newest one (families/here.ts) looks here, and never needs a request of their own for what
 * another just read.
 */
type Listed = {
    userId: string;
    /* How many had been asked for with this one (`askedSoFar`). */
    nth: number;
    /* Only for how old it is. */
    askedAt: number;
    groups: readonly GroupSummary[];
};
let newest: Listed | null = null;
let asked = 0;
/* Every list with a higher `nth` than this was asked for after now. */
export const askedSoFar = () => asked;
/* How often what was known was forgotten: an answer asked for before that is nobody's any more. */
let session = 0;
const listeners = new Set<() => void>();

export async function listed<T extends readonly GroupSummary[]>(
    userId: string,
    ask: () => Promise<T>,
) {
    const nth = ++asked;
    const from = session;
    const askedAt = Date.now();
    const groups = await ask();
    // On the server every account shares this module.
    if (typeof window === 'undefined') return groups;
    // Whoever asked gets it all the same.
    if (from !== session || (newest && newest.nth > nth)) return groups;
    newest = { userId, nth, askedAt, groups };
    for (const listener of listeners) listener();
    return groups;
}
export const newestList = (userId: string) => (newest?.userId === userId ? newest : null);
export function onListed(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}
/* Locked, signed out or another account: the next session asks for itself, and nothing still on its way counts. */
export function forgetList() {
    session++;
    newest = null;
}
