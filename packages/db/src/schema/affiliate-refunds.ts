import { sql } from 'drizzle-orm';
import { bigint, boolean, check, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';

/*
 * What went back of an order, as the provider says, whoever's order it was: `affiliate-due.ts` works
 * out from it what each commission on it still comes to. One row an order, and always the whole of
 * what is known, never a step: the same answer twice changes nothing, and it may be there before the
 * order's own delivery. No amount but the order's, no account and no affiliate.
 */
export const affiliateOrderRefunds = pgTable(
    'affiliate_order_refunds',
    {
        orderId: text('order_id').primaryKey(),
        // The refunds that succeeded, together, by currency: net of tax, in its smallest unit. What is
        // in another currency than the order's counts for nothing.
        refunded: jsonb()
            .notNull()
            .default(sql`'{}'::jsonb`)
            .$type<Record<string, number>>(),
        // Which reading of the provider that is (readingStamp): an older one never replaces it.
        refundsRead: bigint('refunds_read', { mode: 'bigint' }),
        // A payment the customer had their bank ask back: still open, or lost. Won: nothing.
        dispute: text().$type<'open' | 'lost'>(),
        disputesRead: bigint('disputes_read', { mode: 'bigint' }),
        // HushOS refunds it whole itself, whatever the provider lists by now.
        whole: boolean().notNull().default(false),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        check(
            'affiliate_order_refunds_valid',
            sql`jsonb_typeof(${table.refunded}) = 'object' and ${table.dispute} in ('open', 'lost')`,
        ),
    ],
);
