import type { EarningTotals } from '@hushos/billing/api';
import { formatDay } from '@/lib/drive/drive';
import { formatMoney } from '@/lib/platform/format';

/* An affiliate's commission in words: what waits, what is ready to be paid out, and what was. */

export const NOTHING = '–';

export const amountsOf = (earnings: EarningTotals, side: 'waiting' | 'ready' | 'paid') =>
    Object.entries(earnings)
        .filter(([, totals]) => totals[side] !== 0)
        .map(([currency, totals]) => ({
            currency,
            amount: formatMoney(totals[side], currency),
            totals,
        }));

const line = (amounts: Record<string, number>) =>
    Object.entries(amounts)
        .map(([currency, amount]) => formatMoney(amount, currency))
        .join(' · ') || NOTHING;

/* Totals per currency on one line: "$12.00 · ₹900.00", or a dash when nothing. */
export const money = (earnings: EarningTotals, side: 'waiting' | 'paid') =>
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
/* The same on one line, or a dash when there is nothing to pay. */
export const ready = (earnings: EarningTotals) => line(readyAmounts(earnings));

/*
 * What more was paid out than is left of refunded orders, where that is more than there is to pay:
 * "$2" that comes off the next payout, or a dash.
 */
export const comesOff = (earnings: EarningTotals) => comesOffAll([earnings]);
/* The same of several affiliates, each of their own payout. */
export function comesOffAll(all: EarningTotals[]) {
    const off: Record<string, number> = {};
    for (const [currency, { ready }] of all.flatMap((earnings) => Object.entries(earnings)))
        if (ready < 0) off[currency] = (off[currency] ?? 0) - ready;
    return line(off);
}
export const COMES_OFF = 'Comes off the next payout';

/* Nothing waits, is ready, or has yet to come off: their books are closed. */
export const isSettled = (earnings: EarningTotals) =>
    Object.values(earnings).every(({ waiting, ready }) => waiting === 0 && ready === 0);

/* What is owed in all, waiting or ready: "$4 · €6", or a dash when nothing. */
export const owed = (earnings: EarningTotals) =>
    Object.entries(earnings)
        .filter(([, { waiting, ready }]) => waiting + ready > 0)
        .map(([currency, { waiting, ready }]) => formatMoney(waiting + ready, currency))
        .join(' · ') || NOTHING;

/*
 * Several affiliates' earnings together. `ready` is what can be paid out: what comes off for one of
 * them is taken from nobody else's money, and stands by itself (`comesOffAll`).
 */
export function sumEarnings(all: EarningTotals[]): EarningTotals {
    const sum: EarningTotals = {};
    for (const [currency, totals] of all.flatMap((earnings) => Object.entries(earnings))) {
        const so = sum[currency] ?? { waiting: 0, nextReadyAt: null, ready: 0, paid: 0 };
        const days = [so.nextReadyAt, totals.nextReadyAt].filter((day) => day !== null).sort();
        sum[currency] = {
            waiting: so.waiting + totals.waiting,
            nextReadyAt: days[0] ?? null,
            ready: so.ready + Math.max(0, totals.ready),
            paid: so.paid + totals.paid,
        };
    }
    return Object.fromEntries(Object.entries(sum).sort(([a], [b]) => a.localeCompare(b)));
}
