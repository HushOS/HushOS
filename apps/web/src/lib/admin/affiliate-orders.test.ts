import type { AffiliateOrder } from '@hushos/billing/api';
import { expect, test } from 'vitest';
import { formatDay } from '@/lib/drive/drive';
import { orderStands } from './affiliate-orders';

/* What an operator reads of an order before they pay: what a refund takes off, and what it took already. */
const [paidOn, settledOn, readyOn] = ['2026-11-03', '2026-12-05', '2027-01-09'].map(
    (day) => `${day}T12:00:00.000Z`,
) as [string, string, string];
const order = (more: Partial<AffiliateOrder>) =>
    orderStands({
        orderId: 'order_1',
        currency: 'usd',
        netAmount: 1000,
        amount: 200,
        due: 200,
        refunded: null,
        orderPaidAt: paidOn,
        readyAt: readyOn,
        paidAt: null,
        settledAt: null,
        parts: [],
        state: 'waiting',
        ...more,
    });
const paid = { state: 'paid', paidAt: paidOn, due: 0 } as const;
const whole = { refunded: 'whole', amount: 0 } as const;

test.each<[string, Partial<AffiliateOrder>]>([
    [`Ready from ${formatDay(readyOn)}, partly refunded`, { refunded: 'part' }],
    ['Ready', { state: 'ready' }],
    ['Payment disputed', { state: 'disputed' }],
    ['Refunded order', { state: 'ready', due: 0, ...whole }],
    [`Paid out ${formatDay(paidOn)}`, paid],
    [
        `Paid out ${formatDay(paidOn)}. Refunded order, $2 comes off the next payout`,
        { ...paid, ...whole, due: -200 },
    ],
    [
        `Paid out ${formatDay(paidOn)}. Refunded order, came off ${formatDay(settledOn)}`,
        { ...paid, ...whole, settledAt: settledOn },
    ],
    // Settled by hand, before refunds came off by themselves.
    [`Paid out ${formatDay(paidOn)}. Refunded order`, { ...paid, ...whole }],
    [
        `Paid out ${formatDay(paidOn)}, $2 more is ready`,
        { ...paid, due: 200, settledAt: settledOn },
    ],
])('%s', (words, given) => {
    expect(order(given)).toBe(words);
});
