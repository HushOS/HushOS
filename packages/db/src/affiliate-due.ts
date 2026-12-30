import { eq, type SQL, sql } from 'drizzle-orm';
import type { Executor } from './growth';
import { affiliateEarnings, affiliateOrderRefunds } from './schema';

/*
 * What a commission comes to by now, as SQL on `affiliate_earnings` with what went back of its order
 * beside it: `.from(affiliateEarnings).leftJoin(affiliateOrderRefunds, refundsOfOrder)`. The one place
 * that says it. Nothing is written when a refund arrives but the refund itself, so the same facts
 * come to the same sums in whatever order they were heard.
 *
 *     due = earned - paidOut
 *
 * `due` is below zero where more was paid out than is left of the commission: that comes off the next
 * payout, and is above it again if the refund fails after all.
 */
const earning = affiliateEarnings;
const order = affiliateOrderRefunds;

/* Most orders have nothing there: a left join. */
export const refundsOfOrder = eq(order.orderId, earning.orderId);

const refunded = sql`coalesce((${order.refunded} ->> ${earning.currency})::bigint, 0)`;

/*
 * Refunded whole after it was paid out, by a version that left it to an operator to settle with the
 * affiliate: nothing more comes off for it, whatever the provider lists of the order since.
 */
const settledByHand = sql`(${earning.paidAt} is not null and ${earning.paidAmount} is null and ${earning.orderRefundedAt} is not null)`;

/* Nothing is left of the order: refunded whole, or its dispute was lost. It counts as no paid order. */
export const orderGone = sql<boolean>`coalesce(${settledByHand} or ${order.whole} or ${order.dispute} = 'lost' or (${order.orderId} is not null and ${refunded} >= ${earning.netAmount}), false)`;

/* Part of it went back, and part is left. */
export const orderPartlyGone = sql<boolean>`(not ${orderGone} and ${refunded} > 0)`;

/*
 * The commission on what is left of the order: the same share of each one's own part, so by the rates
 * the order was split by. Rounded down for each by itself; never more than they earned at first.
 */
export const earned = sql<number>`(case
    when ${orderGone} then 0
    when ${order.orderId} is null then ${earning.commissionAmount}
    else ${earning.commissionAmount}::bigint * (${earning.netAmount} - ${refunded}) / ${earning.netAmount}
end)::int`;

/* What has left the house for it, after what later payouts took off again. */
export const paidOut = sql<number>`(case
    when ${earning.paidAt} is null or ${settledByHand} then 0
    else coalesce(${earning.paidAmount}, ${earning.commissionAmount})
end)`;

export const due = sql<number>`(${earned} - ${paidOut})`;

/* The customer's bank is asked for it back: what is still to be paid stays until that is decided. */
export const disputed = sql<boolean>`(coalesce(${order.dispute} = 'open', false) and ${due} > 0)`;

/*
 * Whether what is due counts in a payout, where `past` says that the time commissions wait is over
 * for its order. Of one paid out before, whatever changed since counts at once.
 */
export const dueNow = (past: SQL) =>
    sql<boolean>`(not ${disputed} and (${earning.paidAt} is not null or ${past}))`;

/*
 * The same rule for commissions that are on no record, since they are paid by hand: what is left of
 * each, and whether nothing is left of the order.
 */
export async function leftOf(
    { orderId, currency, netAmount }: { orderId: string; currency: string; netAmount: number },
    amounts: number[],
    executor: Executor,
) {
    // The order itself first, also where nobody has a part of it.
    const { rows } = await executor.execute<{ gone: boolean; amount: number }>(sql`
        with affiliate_earnings as (
            select ${orderId}::text as order_id, ${currency}::text as currency,
                ${netAmount}::int as net_amount, part.amount as commission_amount, part.at,
                null::timestamptz as paid_at, null::int as paid_amount,
                null::timestamptz as order_refunded_at
            from unnest(${sql.param([0, ...amounts])}::int[]) with ordinality as part(amount, at)
        )
        select ${orderGone} as gone, ${earned} as amount
        from affiliate_earnings left join ${affiliateOrderRefunds} on ${refundsOfOrder}
        order by affiliate_earnings.at`);
    const [first, ...parts] = rows;
    return { gone: first!.gone, amounts: parts.map(({ amount }) => amount) };
}
