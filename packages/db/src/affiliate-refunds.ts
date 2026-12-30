import { and, asc, eq, sql } from 'drizzle-orm';
import type { ReadingStamp } from './billing';
import { db } from './client';
import type { Executor } from './growth';
import { affiliateEarnings, affiliateOrderRefunds, affiliateWithdrawnOrders } from './schema';

/*
 * Keeps what went back of orders, as the provider says it, for the commissions on them
 * (affiliate-due.ts). Each write is the whole of what one reading found of an order, and `read` says
 * when that reading began (readingStamp, taken before the first call): one that began earlier than the
 * reading kept writes nothing, so two that overlap can finish in either order. An order that a reading
 * didn't come to isn't in it, and stays as it is: never pass one as refunded by nothing.
 *
 * No commission is touched, so this waits for no payout and no payout for it.
 */

// One statement's worth, in one order everywhere, so that two readings never wait for each other.
const AT_ONCE = 1000;
function* batches<T>(orders: ReadonlyMap<string, T>) {
    const all = [...orders].sort(([a], [b]) => (a < b ? -1 : 1));
    for (let from = 0; from < all.length; from += AT_ONCE) yield all.slice(from, from + AT_ONCE);
}

/*
 * The refunds of these orders that succeeded, added up by currency; an empty sum where every one has
 * failed. What is in another currency than the order's is kept, and counts for nothing.
 */
export async function noteRefunds(
    orders: ReadonlyMap<string, Record<string, number>>,
    read: ReadingStamp,
) {
    // Every sum of commissions reads these: an amount that is none would fail them all.
    for (const amount of [...orders.values()].flatMap((refunded) => Object.values(refunded)))
        if (!Number.isSafeInteger(amount) || amount < 0)
            throw new RangeError('A refund’s amount is a whole number of the smallest unit.');
    for (const batch of batches(orders)) {
        const said = JSON.stringify(batch.map(([order, refunded]) => ({ order, refunded })));
        await db.execute(sql`
            insert into ${affiliateOrderRefunds} as r (order_id, refunded, refunds_read)
            select "order", refunded, ${read}::bigint
            from jsonb_to_recordset(${said}::jsonb) as s("order" text, refunded jsonb)
            on conflict (order_id) do update
                set refunded = excluded.refunded, refunds_read = excluded.refunds_read
                where r.refunds_read is null or r.refunds_read < excluded.refunds_read`);
    }
}

/* Orders with a commission and a refund in another currency than theirs: nothing came off for it. */
export async function ordersRefundedInAnotherCurrency() {
    const { rows } = await db.execute<{ order_id: string }>(sql`
        select r.order_id from ${affiliateOrderRefunds} r
        where exists (
            select 1 from ${affiliateEarnings} e, jsonb_each_text(r.refunded) back
            where e.order_id = r.order_id and back.key <> e.currency and back.value::bigint > 0
        )
        order by r.order_id`);
    return rows.map((row) => row.order_id);
}

/* How the dispute of each of these orders stands: open, lost, or null for one that takes nothing. */
export async function noteDisputes(
    orders: ReadonlyMap<string, 'open' | 'lost' | null>,
    read: ReadingStamp,
) {
    for (const batch of batches(orders)) {
        const said = JSON.stringify(batch.map(([order, dispute]) => ({ order, dispute })));
        await db.execute(sql`
            insert into ${affiliateOrderRefunds} as r (order_id, dispute, disputes_read)
            select "order", dispute, ${read}::bigint
            from jsonb_to_recordset(${said}::jsonb) as s("order" text, dispute text)
            on conflict (order_id) do update
                set dispute = excluded.dispute, disputes_read = excluded.disputes_read
                where r.disputes_read is null or r.disputes_read < excluded.disputes_read`);
    }
}

/* HushOS refunds the order whole: nothing of it earns, also while the provider doesn't list that yet. */
export const noteRefundedWhole = (orderId: string, executor: Executor = db) =>
    executor
        .insert(affiliateOrderRefunds)
        .values({ orderId, whole: true })
        .onConflictDoUpdate({ target: affiliateOrderRefunds.orderId, set: { whole: true } });

/*
 * The provider refused HushOS's refund of the order since its payment is disputed: nothing is refunded
 * whole any more, and what isn't paid out waits for the dispute, from this moment on and not only from
 * the next reading of them. `read` is from before the refused call: a reading begun since knows
 * better, and one that is lost stays lost. An order that had no commission yet stays without
 * (withdrawEarning).
 */
export async function noteRefundDisputed(orderId: string, read: ReadingStamp) {
    const newer = sql`((r.disputes_read is null or r.disputes_read < excluded.disputes_read) and r.dispute is distinct from 'lost')`;
    await db.execute(sql`
        insert into ${affiliateOrderRefunds} as r (order_id, dispute, disputes_read)
        values (${orderId}, 'open', ${read}::bigint)
        on conflict (order_id) do update set
            whole = false,
            dispute = case when ${newer} then excluded.dispute else r.dispute end,
            disputes_read = case when ${newer} then excluded.disputes_read else r.disputes_read end`);
}

/*
 * The orders an operator was told to pay by hand and of which something went back: how much by
 * currency, and whether that is all of it whatever the order came to. Only the provider knows its amount.
 */
export async function refundedByHand() {
    const { orderId, refunded, whole, dispute } = affiliateOrderRefunds;
    return db
        .select({
            orderId,
            refunded,
            gone: sql<boolean>`(${whole} or coalesce(${dispute} = 'lost', false))`,
        })
        .from(affiliateOrderRefunds)
        .innerJoin(affiliateWithdrawnOrders, eq(affiliateWithdrawnOrders.orderId, orderId))
        .where(
            and(
                eq(affiliateWithdrawnOrders.reason, 'by-hand'),
                sql`(${whole} or ${dispute} = 'lost' or ${refunded} <> '{}')`,
            ),
        )
        .orderBy(asc(orderId));
}
