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

/* One seat for each friend who can still bring space, or has; words alone outside 2 to 10. */
export function seatsOf({ given, bonus, earned, most }: RewardStanding) {
    if (!given || earned % bonus !== 0n) return null;
    const total = Number(most / bonus);
    return total >= 2 && total <= 10 ? { taken: Number(earned / bonus), total } : null;
}

/* The link as people read it. Without https only where a browser adds it back by itself. */
export const linkText = (url: string) => url.replace(/^https:\/\//, '');

/*
 * The figures this browser last showed, so a friend who joined since takes their seat once, the
 * first time it is seen here. Null on a first visit, which has nothing to compare with.
 */
const SEEN = 'hushos.invites-seen:';
export type InviteFigures = {
    joined: number;
    signupBytes: string;
    paidCount: number;
    paidBytes: string;
};

export function readInvitesSeen(userId: string): InviteFigures | null {
    try {
        const seen = JSON.parse(localStorage.getItem(`${SEEN}${userId}`) ?? 'null') as unknown;
        if (!Array.isArray(seen)) return null;
        const [joined, signupBytes, paidCount, paidBytes] = seen as unknown[];
        const bytes = (value: unknown) => typeof value === 'string' && /^\d{1,20}$/.test(value);
        if (!Number.isInteger(joined) || !Number.isInteger(paidCount)) return null;
        if (!bytes(signupBytes) || !bytes(paidBytes)) return null;
        return { joined, signupBytes, paidCount, paidBytes } as InviteFigures;
    } catch {
        return null;
    }
}

export function writeInvitesSeen(userId: string, seen: InviteFigures) {
    try {
        localStorage.setItem(
            `${SEEN}${userId}`,
            JSON.stringify([seen.joined, seen.signupBytes, seen.paidCount, seen.paidBytes]),
        );
    } catch {
        // Storage refused: the page is whole without it, and nothing moves.
    }
}
