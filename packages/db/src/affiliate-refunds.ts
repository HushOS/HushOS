import { sql } from 'drizzle-orm';
import type { ReadingStamp } from './billing';
import { db } from './client';
import type { Executor } from './growth';
import { affiliateEarnings, affiliateOrderRefunds } from './schema';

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
 * failed. Returns the orders with a refund in a currency other than their own, which counts for
 * nothing: once, when that is first found, for the log.
 */
export async function noteRefunds(
    orders: ReadonlyMap<string, Record<string, number>>,
    read: ReadingStamp,
) {
    // Every sum of commissions reads these: an amount that is none would fail them all.
    for (const amount of [...orders.values()].flatMap((refunded) => Object.values(refunded)))
        if (!Number.isSafeInteger(amount) || amount < 0)
            throw new RangeError('A refund’s amount is a whole number of the smallest unit.');
    const strange: string[] = [];
    for (const batch of batches(orders)) {
        const said = JSON.stringify(batch.map(([order, refunded]) => ({ order, refunded })));
        // One statement: `before` is what was there when it began.
        const { rows } = await db.execute<{ order_id: string }>(sql`
            with said as (
                select "order", refunded from jsonb_to_recordset(${said}::jsonb) as s("order" text, refunded jsonb)
            ), before as (
                select r.order_id, r.refunded from ${affiliateOrderRefunds} r join said on said."order" = r.order_id
            ), written as (
                insert into ${affiliateOrderRefunds} as r (order_id, refunded, refunds_read)
                select "order", refunded, ${read}::bigint from said
                on conflict (order_id) do update
                    set refunded = excluded.refunded, refunds_read = excluded.refunds_read
                    where r.refunds_read is null or r.refunds_read < excluded.refunds_read
                returning r.order_id, r.refunded
            )
            select w.order_id from written w left join before b on b.order_id = w.order_id
            where w.refunded is distinct from b.refunded and exists (
                select 1 from ${affiliateEarnings} e, jsonb_each_text(w.refunded) back
                where e.order_id = w.order_id and back.key <> e.currency and back.value::bigint > 0
            )
            order by w.order_id`);
        strange.push(...rows.map((row) => row.order_id));
    }
    return strange;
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
