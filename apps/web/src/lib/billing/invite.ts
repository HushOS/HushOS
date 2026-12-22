import type { RewardTotals } from '@hushos/billing/api';
import { formatSpace } from '@/lib/platform/format';

/*
 * What the Invite friends page says about one kind of reward. Every figure comes from the server's
 * settings: a self-hosted server can give another amount, another most, or nothing at all.
 */
export function rewardStanding(reward: RewardTotals) {
    const bonus = BigInt(reward.bonusBytes);
    const cap = BigInt(reward.capBytes);
    const earned = BigInt(reward.bytes);
    // A friend brings a whole bonus or none, so the most is a number of bonuses, not the cap itself.
    const left = bonus > 0n && cap > earned ? (cap - earned) / bonus : 0n;
    const most = earned + left * bonus;
    return { given: bonus > 0n, full: left === 0n, bonus, earned, most };
}
export type RewardStanding = ReturnType<typeof rewardStanding>;

/* "2 of 5 GB", or "500 MB of 1 GB" where the units differ. */
function outOf(earned: bigint, most: bigint) {
    const [now, all] = [formatSpace(String(earned)), formatSpace(String(most))];
    const unit = all.slice(all.lastIndexOf(' '));
    return `${now.endsWith(unit) ? now.slice(0, -unit.length) : now} of ${all}`;
}

/* How far one reward has come: "Up to 5 GB", "2 joined · 2 of 5 GB", "12 joined · all 5 GB". */
export function rewardProgress(count: number, did: string, { earned, most, full }: RewardStanding) {
    const who = count > 0 ? `${count} ${did}` : null;
    const space =
        most === 0n
            ? null
            : earned === 0n
              ? `${who ? 'up' : 'Up'} to ${formatSpace(String(most))}`
              : full
                ? `all ${formatSpace(String(earned))}`
                : outOf(earned, most);
    return [who, space].filter(Boolean).join(' · ');
}

/*
 * One seat for each friend who can still bring space, or has; words alone outside 2 to 10. A seat
 * is a friend, so `count` of them are taken. Where that many of today's bonus isn't what was
 * earned, the bonus has changed since, and no seat stands for the same space as another.
 */
export function seatsOf({ given, bonus, earned, most }: RewardStanding, count: number) {
    if (!given || BigInt(count) * bonus !== earned) return null;
    const total = Number(most / bonus);
    return total >= 2 && total <= 10 ? { taken: count, total } : null;
}

/*
 * The figures this browser last showed, so a friend who joined since takes their seat once, the
 * first time it is seen here. Null on a first visit, which has nothing to compare with. `at` is
 * when the server gave them.
 */
const SEEN = 'hushos.invites-seen:';
export type InviteFigures = {
    joined: number;
    signupCount: number;
    signupBytes: string;
    paidCount: number;
    paidBytes: string;
    at: number;
};

export function readInvitesSeen(userId: string): InviteFigures | null {
    try {
        const seen = JSON.parse(localStorage.getItem(`${SEEN}${userId}`) ?? 'null') as unknown;
        if (!Array.isArray(seen) || seen.length !== 6) return null;
        const [joined, signupCount, signupBytes, paidCount, paidBytes, at] = seen as unknown[];
        const bytes = (value: unknown) => typeof value === 'string' && /^\d{1,20}$/.test(value);
        if (![joined, signupCount, paidCount, at].every(Number.isSafeInteger)) return null;
        if (!bytes(signupBytes) || !bytes(paidBytes)) return null;
        return { joined, signupCount, signupBytes, paidCount, paidBytes, at } as InviteFigures;
    } catch {
        return null;
    }
}

/*
 * What to show now, given what this tab has, kept as seen. Another tab may have had a newer
 * answer: that one stays, on screen and as seen, until this tab has asked again. A time still to
 * come is a clock that was set back, and holds nothing up.
 */
export function seeInvites(userId: string, mine: InviteFigures): InviteFigures {
    const seen = readInvitesSeen(userId);
    if (seen && seen.at > mine.at && seen.at <= Date.now()) return seen;
    try {
        const { joined, signupCount, signupBytes, paidCount, paidBytes, at } = mine;
        localStorage.setItem(
            `${SEEN}${userId}`,
            JSON.stringify([joined, signupCount, signupBytes, paidCount, paidBytes, at]),
        );
    } catch {
        // Storage refused: the page is whole without it, and nothing moves.
    }
    return mine;
}
