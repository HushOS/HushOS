import type { AffiliateOrder } from '@hushos/billing/api';
import { formatDay } from '@/lib/drive/drive';
import { formatMoney } from '@/lib/platform/format';

/* Where an affiliate's part of an order stands, in words: when it is paid, and what a refund does to it. */
export function orderStands({
    state,
    refunded,
    due,
    currency,
    readyAt,
    paidAt,
    settledAt,
}: AffiliateOrder) {
    if (state === 'disputed') return 'Payment disputed';
    if (state !== 'paid') {
        if (refunded === 'whole') return 'Refunded order';
        const when = state === 'ready' ? 'Ready' : `Ready from ${formatDay(readyAt)}`;
        return refunded ? `${when}, partly refunded` : when;
    }
    const paid = `Paid out ${formatDay(paidAt)}`;
    const why = refunded === 'whole' ? 'Refunded order' : 'Partly refunded';
    if (due < 0) return `${paid}. ${why}, ${formatMoney(-due, currency)} comes off the next payout`;
    // A refund that came off and failed after all.
    if (due > 0) return `${paid}, ${formatMoney(due, currency)} more is ready`;
    if (!refunded) return paid;
    return settledAt ? `${paid}. ${why}, came off ${formatDay(settledAt)}` : `${paid}. ${why}`;
}
