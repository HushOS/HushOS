import type { EarningTotals } from '@hushos/billing/api';
import { formatDay } from '@/lib/drive/drive';
import { formatMoney } from '@/lib/platform/format';

/* An affiliate's commission in words: what waits, what is ready to be paid out, and what was. */

export const NOTHING = '–';

const amountsOf = (earnings: EarningTotals, side: 'waiting' | 'ready' | 'paid') =>
    Object.entries(earnings)
        .filter(([, totals]) => totals[side] > 0)
        .map(([currency, totals]) => ({
            currency,
            amount: formatMoney(totals[side], currency),
            totals,
        }));

/* Totals per currency on one line: "$12.00 · ₹900.00", or a dash when nothing. */
export const money = (earnings: EarningTotals, side: 'waiting' | 'ready' | 'paid') =>
    amountsOf(earnings, side)
        .map(({ amount }) => amount)
        .join(' · ') || NOTHING;

/* What isn't ready yet, by currency, and the day the first of it is: "$20", "from 9 Jan". */
export const waitingAmounts = (earnings: EarningTotals) =>
    amountsOf(earnings, 'waiting').map(({ currency, amount, totals }) => ({
        currency,
        amount,
        from: totals.nextReadyAt ? `from ${formatDay(totals.nextReadyAt)}` : '',
    }));

/* The same on one line. */
export const waiting = (earnings: EarningTotals) =>
    waitingAmounts(earnings)
        .map(({ amount, from }) => `${amount} ${from}`.trim())
        .join(' · ') || NOTHING;

/* What is ready, by currency, as the operator is shown it and sends it back with "Mark as paid". */
export const readyAmounts = (earnings: EarningTotals) =>
    Object.fromEntries(
        Object.entries(earnings)
            .filter(([, totals]) => totals.ready > 0)
            .map(([currency, totals]) => [currency, totals.ready]),
    );
