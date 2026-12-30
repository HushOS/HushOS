import type { GroupSummary } from './api';

/*
 * The account's newest list of families (route 2), whoever asked for it: a page, the sidebar or the
 * app-wide pass, which reads it for itself on any screen. With the time it was asked, not answered: what
 * it says was so then. Everybody who asks does it through `listed`; whoever goes by the newest one
 * (families/here.ts) looks here, and never needs a request of their own for what another just read.
 */
type Listed = { userId: string; askedAt: number; groups: readonly GroupSummary[] };
let newest: Listed | null = null;
const listeners = new Set<() => void>();

export async function listed<T extends readonly GroupSummary[]>(
    userId: string,
    ask: () => Promise<T>,
) {
    const askedAt = Date.now();
    const groups = await ask();
    // On the server every account shares this module.
    if (typeof window === 'undefined') return groups;
    if (newest?.userId === userId && newest.askedAt > askedAt) return groups;
    newest = { userId, askedAt, groups };
    for (const listener of listeners) listener();
    return groups;
}
export const newestList = (userId: string) => (newest?.userId === userId ? newest : null);
export function onListed(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}
/* Locked or signed out: the next session asks for itself. */
export function forgetList() {
    newest = null;
}
