import type { AffiliateView } from '@hushos/billing/api';
import { describeCommission } from '@/lib/billing/growth';

/*
 * The operators' affiliates as the tree they are, and what a change in it would mean, in words. The
 * server decides every rule here again under its own lock; this only says beforehand what it will say.
 */

const LEVELS = 3;

/* Whoever is above one, the nearest first. */
export function chainAbove(one: AffiliateView, all: AffiliateView[]) {
    const above: AffiliateView[] = [];
    for (let id = one.parentId; id; id = above.at(-1)!.parentId) {
        const next = all.find((other) => other.id === id);
        if (!next || above.includes(next)) break;
        above.push(next);
    }
    return above;
}

/* Everybody below one, at any depth, removed ones too. */
export const allBelow = (one: AffiliateView, all: AffiliateView[]) =>
    all.filter((other) => chainAbove(other, all).some(({ id }) => id === one.id));

/* What to call somebody in a sentence about another: a deleted account has no name to use. */
const nameOf = (one: AffiliateView) => (one.accountDeleted ? 'the affiliate above' : one.name);
const sentence = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/* "Ada keeps 10%": what a rate leaves the one above, of each order. Nothing at the top. */
export function keeps(above: AffiliateView | undefined, bps: number) {
    if (!above) return null;
    const left = Math.max(0, above.commissionBps - bps);
    return `${nameOf(above)} keeps ${describeCommission(left)}`;
}

/* What a rate means before it is saved: who gets what, and whom it brings down with it. */
export function rateWords(
    bps: number,
    above: AffiliateView | undefined,
    below: AffiliateView[] = [],
) {
    const kept = keeps(above, bps);
    const lowered = below.filter((one) => one.commissionBps > bps && !one.earningEndedAt);
    const down =
        lowered.length === 1
            ? ` ${sentence(nameOf(lowered[0]!))} goes down to ${describeCommission(bps)} too.`
            : lowered.length
              ? ` ${lowered.length} below go down to ${describeCommission(bps)} too.`
              : '';
    return `They earn ${describeCommission(bps)}${kept ? `, ${kept}` : ''}.${down}`;
}

/* Beside the name: nothing for one who works. */
export function stateWords(one: AffiliateView, all: AffiliateView[]) {
    if (one.endedAt) return 'Removed';
    if (!one.active) return 'Paused';
    if (one.live) return null;
    const pausedBy = chainAbove(one, all).find((above) => !above.active);
    return pausedBy ? `Paused with ${nameOf(pausedBy)}` : 'Paused';
}

export type AffiliateRow = { affiliate: AffiliateView; depth: number };

/*
 * The rows of the tree, each followed by those below. Somebody whose place above isn't shown (it
 * was removed) comes under the nearest one that is, or at the top: nobody is ever left out.
 */
export function treeRows(all: AffiliateView[], shown: (one: AffiliateView) => boolean) {
    const under = new Map<string | null, AffiliateView[]>();
    for (const one of all.filter(shown)) {
        const above = chainAbove(one, all).find(shown)?.id ?? null;
        under.set(above, [...(under.get(above) ?? []), one]);
    }
    const rows: AffiliateRow[] = [];
    const add = (above: string | null, depth: number) => {
        for (const affiliate of under.get(above) ?? []) {
            rows.push({ affiliate, depth });
            add(affiliate.id, depth + 1);
        }
    };
    add(null, 0);
    return rows;
}

export type Place = { above: AffiliateView | null; depth: number; refused: string | null };

/* Where one can be moved, with why not where they can't. */
export function placesFor(one: AffiliateView, all: AffiliateView[]): Place[] {
    const below = allBelow(one, all);
    const branch = [one, ...below];
    const depth = Math.max(...branch.map(({ level }) => level)) - one.level;
    const people = new Set(
        branch.flatMap(({ userId, endedAt }) => (endedAt ? [] : (userId ?? []))),
    );
    const topOf = (other: AffiliateView) => chainAbove(other, all).at(-1) ?? other;
    const personIn = (above: AffiliateView) =>
        all.find(
            (other) =>
                other.userId !== null &&
                people.has(other.userId) &&
                !other.endedAt &&
                !branch.includes(other) &&
                topOf(other).id === topOf(above).id,
        );
    const refusal = (above: AffiliateView) => {
        if (above.id === one.parentId) return 'They are here now.';
        if (below.includes(above)) return `Is below ${one.name}.`;
        if (above.level === LEVELS) return 'Is on the third level, the last one.';
        if (above.level + 1 + depth > LEVELS)
            return `Would put those below ${one.name} on a fourth level.`;
        if (one.commissionBps > above.commissionBps)
            return `Gets ${describeCommission(above.commissionBps)}, less than ${one.name}.`;
        const same = personIn(above);
        return same ? `${same.name} is in this tree with the same account.` : null;
    };
    return [
        { above: null, depth: 0, refused: one.parentId ? null : 'They are here now.' },
        ...treeRows(all, (other) => !other.endedAt && other.id !== one.id).map((row) => ({
            above: row.affiliate,
            depth: row.depth,
            refused: refusal(row.affiliate),
        })),
    ];
}

/* What a move means, before it is made. */
export function moveWords(one: AffiliateView, above: AffiliateView | null, all: AffiliateView[]) {
    const words = [rateWords(one.commissionBps, above ?? undefined)];
    const stopped = above && [above, ...chainAbove(above, all)].find(({ active }) => !active);
    if (one.live && stopped) words.push(`Their code stops, as ${nameOf(stopped)} is paused.`);
    if (one.active && !one.live && !stopped) words.push('Their code works again.');
    const down = (above?.level ?? 0) + 1 - one.level;
    for (const { name, level, mayBringIn } of [one, ...allBelow(one, all)])
        if (mayBringIn && level + down === LEVELS)
            words.push(`${name} can’t bring in others there.`);
    words.push('From the next payment on.');
    return words.join(' ');
}
