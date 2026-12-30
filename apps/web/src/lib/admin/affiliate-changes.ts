import type { AffiliateChange, AffiliateChangeValue } from '@hushos/billing/api';
import { describeCommission } from '@/lib/billing/percent';
import { formatMoney } from '@/lib/platform/format';

/* The record of changes in words: what was done to an affiliate, and who did it. */

const rate = (value: AffiliateChangeValue | null) => describeCommission(value?.bps ?? 0);
const place = (value: AffiliateChangeValue | null) =>
    value?.parent ? `below ${value.parent.name ?? 'a deleted affiliate'}` : 'directly under HushOS';

const amounts = (sums: Record<string, number> = {}) =>
    Object.entries(sums)
        .map(([currency, amount]) => formatMoney(amount, currency))
        .join(' · ');

export function changeWords({ what, before, after }: AffiliateChange) {
    switch (what) {
        case 'added':
            return `Added ${place(after)}, at ${rate(after)}`;
        case 'rate':
            return `Commission from ${rate(before)} to ${rate(after)}`;
        case 'code':
            return `Code from ${before?.code ?? ''} to ${after?.code ?? ''}`;
        case 'place':
            return `Moved from ${place(before)} to ${place(after)}`;
        case 'may-bring-in':
            return after?.on ? 'May bring in others' : 'Can’t bring in others any more';
        case 'active':
            return after?.on ? 'Resumed' : 'Paused';
        case 'ended':
            return 'Removed';
        case 'earning-ended':
            return 'Commission stopped';
        case 'removed':
            return 'Deleted';
        case 'paid':
            return after?.off
                ? `Paid out ${amounts(after.paid)}, ${amounts(after.off)} off for refunded orders`
                : `Paid out ${amounts(after?.paid)}`;
    }
}

export const changedBy = ({ role, name }: AffiliateChange['by']) =>
    name ??
    {
        operator: 'An operator',
        above: 'The affiliate above',
        self: 'The affiliate',
        system: 'HushOS',
    }[role];
