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
    nth: number;
    /* Only for how old it is. */
    askedAt: number;
    groups: readonly GroupSummary[];
};
let newest: Listed | null = null;
let asked = 0;
/* Asked for and not answered yet, and for which account. */
const waiting = new Map<number, string>();
/*
 * Up to which one a list says nothing any more: asked for before a take-over was stopped, or before news of
 * one, it may still name what ended, or not name yet what began. It lies here and not with whoever heard of
 * it, so it holds for everybody who goes by a list, and as long as the list does.
 */
let outdated = 0;
export function outdateLists() {
    outdated = asked;
}
/* One asked for since is on its way: for this account, as another one's is not kept. */
export const listComing = (userId: string) =>
    [...waiting].some(([nth, by]) => nth > outdated && by === userId);
/* When a list was last asked for only because somebody was here (families/here.ts), with an answer or without. */
let askedAlone = 0;
export const lastAskedAlone = () => askedAlone;
export function askingAlone() {
    askedAlone = Date.now();
}
/* How often what was known was forgotten: an answer asked for before that is nobody's any more. */
let session = 0;
export const listSession = () => session;
/* The account unlocked here, once one was (`listsOf`). */
let account: string | null = null;
const listeners = new Set<() => void>();

export async function listed<T extends readonly GroupSummary[]>(
    userId: string,
    ask: () => Promise<T>,
) {
    const nth = ++asked;
    const from = session;
    const askedAt = Date.now();
    waiting.set(nth, userId);
    const groups = await ask().finally(() => waiting.delete(nth));
    // On the server every account shares this module.
    if (typeof window === 'undefined') return groups;
    // Whoever asked gets it all the same. Work begun for another account may ask with this one's session.
    if (from !== session || (account && account !== userId)) return groups;
    if (newest && newest.nth > nth) return groups;
    newest = { userId, nth, askedAt, groups };
    for (const listener of listeners) listener();
    return groups;
}
/* The last one, outdated or not: who managed a family by it, never what is so now. */
export const lastList = (userId: string) => (newest?.userId === userId ? newest : null);
/* The newest one to go by: none while the last is outdated. */
export function newestList(userId: string) {
    const last = lastList(userId);
    return last && last.nth > outdated ? last : null;
}
export function onListed(listener: () => void) {
    listeners.add(listener);
    return () => void listeners.delete(listener);
}
/* Signed out, or `listsOf`: the next session asks for itself, and nothing still on its way counts. */
export function forgetList() {
    session++;
    newest = null;
    outdated = 0;
    askedAlone = 0;
    waiting.clear();
}
/* Locked (null) or unlocked. An unlock ends nothing: a list read while it was locked is this account's too. */
export function listsOf(userId: string | null) {
    if (account) forgetList();
    account = userId;
}
