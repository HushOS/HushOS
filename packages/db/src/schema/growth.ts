import { sql } from 'drizzle-orm';
import {
    bigint,
    boolean,
    check,
    foreignKey,
    index,
    integer,
    jsonb,
    pgTable,
    text,
    timestamp,
    unique,
    uniqueIndex,
    uuid,
} from 'drizzle-orm/pg-core';
import { bytea, users } from './auth';
import { storageEntitlements } from './storage';

/*
 * Two ways a person arrives through someone else, sharing one attribution:
 *
 * Referrals: every account has a code. Someone who signs up through it gives
 * both people extra storage, up to a cap per referrer. Paid in storage,
 * never money, and granted as an ordinary storage entitlement.
 *
 * Affiliates: creators the operators enrol by hand. Each has a slug for a
 * landing page, a coupon code that is also a discount at the payment
 * provider, and a commission on what the people they bring in pay. Earnings
 * are recorded per paid order and ready to be paid out once its refund window has
 * passed; paying them out happens outside the system, and an operator marks them paid. An affiliate can have others below them, two
 * levels down at most: a sale then pays everyone above the seller out of the
 * same commission, never on top of it.
 */

export const referralCodes = pgTable('referral_codes', {
    userId: uuid('user_id')
        .primaryKey()
        .references(() => users.id, { onDelete: 'cascade' }),
    // Lower-case, unambiguous letters and digits; what the invite link carries.
    code: text().notNull().unique(),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export type DiscountRefusal = { tries: number; nextAt: string; toldAt: string };

export const affiliates = pgTable(
    'affiliates',
    {
        id: uuid().defaultRandom().primaryKey(),
        // The creator's own account, when they have one: it shows their earnings in Drive.
        userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
        // An email the operator gave with no account behind it yet, normalised: the account
        // registered with it is linked at sign-up, and this is cleared. Null once linked.
        pendingEmail: text('pending_email'),
        name: text().notNull(),
        // The landing page: /go/<slug>. Lower-case letters, digits and dashes.
        slug: text().notNull().unique(),
        // The coupon, upper-case, also registered as a discount code at the provider.
        code: text().notNull().unique(),
        percentOff: integer('percent_off').notNull(),
        // How long the discount lasts on a subscription, as the provider defines it.
        duration: text().notNull().$type<'once' | 'forever' | 'repeating'>(),
        durationMonths: integer('duration_months'),
        // Commission on the net amount of every paid order the affiliate brought in.
        commissionBps: integer('commission_bps').notNull(),
        // The provider's discount, applied to checkouts started with this code. It stays when the
        // place ends: renewals of customers who only typed the code name the affiliate by it alone.
        providerDiscountId: text('provider_discount_id'),
        /*
         * What the provider last said of that discount: whether its code can be redeemed. Null while
         * it is being asked for a change, and for as long as its answer isn't known: a page or a
         * checkout promises it only where this is true. Whoever finds it other than the place itself
         * (`live`) asks for the change, under the affiliate's lock (settleDiscount).
         */
        providerDiscountWorks: boolean('provider_discount_works').default(true),
        // The provider wouldn't change it: how often in a row, when to ask again, when that was logged.
        providerDiscountRefused: jsonb('provider_discount_refused').$type<DiscountRefusal>(),
        active: boolean().notNull().default(true),
        notes: text(),
        /*
         * The place in the tree: who brought this one in, and how deep it is. `top_id` is the
         * enrolled affiliate everyone in the tree is under, null for that one itself. What the
         * two generated columns are for is the foreign key below: a parent is in the same tree and
         * exactly one level up, so no circle and no fourth level can be written.
         */
        parentId: uuid('parent_id'),
        topId: uuid('top_id'),
        level: integer().notNull().default(1),
        parentLevel: integer('parent_level').generatedAlwaysAs(sql`level - 1`),
        treeId: uuid('tree_id').generatedAlwaysAs(sql`coalesce(top_id, id)`),
        // An operator enrolled them, or they said yes to somebody above. It stays as places change,
        // and says what becomes of the place when their account is deleted (endAffiliatesOf).
        origin: text().notNull().default('enrolled').$type<'enrolled' | 'invited'>(),
        // Whether they may bring in affiliates of their own; an operator turns it on.
        mayBringIn: boolean('may_bring_in').notNull().default(false),
        /*
         * Removed by whoever is above, or gone by themselves: their page and code stop, and what
         * customers they already brought go on paying still earns them their commission, unless an
         * operator ended that too (`earning_ended_at`, for orders paid after it).
         */
        endedAt: timestamp('ended_at', { withTimezone: true }),
        earningEndedAt: timestamp('earning_ended_at', { withTimezone: true }),
        // Their account was deleted: the name stays only while they are owed something (forgetPaidNames).
        accountDeletedAt: timestamp('account_deleted_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
        updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        check(
            'affiliates_valid',
            sql`${table.percentOff} between 1 and 100 and ${table.commissionBps} between 0 and 10000 and (${table.duration} <> 'repeating' or ${table.durationMonths} between 1 and 36)`,
        ),
        unique('affiliates_place_key').on(table.id, table.level, table.treeId),
        foreignKey({
            name: 'affiliates_parent_fk',
            columns: [table.parentId, table.parentLevel, table.treeId],
            foreignColumns: [table.id, table.level, table.treeId],
        }),
        index('affiliates_parent_idx').on(table.parentId),
        // One person, one place in a tree: nobody is below themselves.
        uniqueIndex('affiliates_person_idx')
            .on(table.treeId, table.userId)
            .where(sql`${table.userId} is not null and ${table.endedAt} is null`),
        check('affiliates_origin', sql`${table.origin} in ('enrolled', 'invited')`),
        check(
            'affiliates_place_valid',
            sql`${table.level} between 1 and 3 and (${table.level} = 1) = (${table.parentId} is null) and (${table.level} = 1) = (${table.topId} is null) and (${table.level} < 3 or not ${table.mayBringIn}) and (${table.earningEndedAt} is null or ${table.endedAt} is not null)`,
        ),
    ],
);

/*
 * A discount an affiliate had before the one they have now. Subscriptions sold with it renew under
 * its id, and customers who only typed the code are tied to the affiliate by nothing else.
 */
export const affiliatePastDiscounts = pgTable(
    'affiliate_past_discounts',
    {
        providerDiscountId: text('provider_discount_id').primaryKey(),
        affiliateId: uuid('affiliate_id')
            .notNull()
            .references(() => affiliates.id, { onDelete: 'cascade' }),
        replacedAt: timestamp('replaced_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [index('affiliate_past_discounts_affiliate_idx').on(table.affiliateId)],
);

/*
 * A slug or code somebody has given up, as a hash: links with it are still out there. Whoever
 * had it may take it back and an operator may give it to anybody; an affiliate can't give it to
 * somebody else. Kept for good. Null: its account was deleted, or an affiliate nothing ever came of.
 */
export const affiliateFormerHandles = pgTable(
    'affiliate_former_handles',
    {
        handleHash: bytea('handle_hash').primaryKey(),
        affiliateId: uuid('affiliate_id').references(() => affiliates.id, { onDelete: 'set null' }),
    },
    (table) => [index('affiliate_former_handles_affiliate_idx').on(table.affiliateId)],
);

/*
 * An open invitation to a place below `affiliate_id`, by mail to `normalized_email`. Answered, taken
 * back, run out, or with the place or the inviter's account gone, the row goes: whoever invited sees
 * no more than that. Its code is held for it.
 */
export const affiliateInvitations = pgTable(
    'affiliate_invitations',
    {
        id: uuid().defaultRandom().primaryKey(),
        affiliateId: uuid('affiliate_id')
            .notNull()
            .references(() => affiliates.id, { onDelete: 'cascade' }),
        // The account the place was at the time: another one linked to it since didn't send this.
        invitedBy: uuid('invited_by')
            .notNull()
            .references(() => users.id, { onDelete: 'cascade' }),
        normalizedEmail: text('normalized_email').notNull(),
        code: text().notNull().unique(),
        commissionBps: integer('commission_bps').notNull(),
        mayBringIn: boolean('may_bring_in').notNull(),
        tokenHash: bytea('token_hash').notNull().unique(),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
        expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        unique('affiliate_invitations_address_key').on(table.affiliateId, table.normalizedEmail),
        index('affiliate_invitations_invited_by_idx').on(table.invitedBy),
        index('affiliate_invitations_expires_idx').on(table.expiresAt),
        check('affiliate_invitations_rate', sql`${table.commissionBps} between 100 and 10000`),
    ],
);

export const AFFILIATE_CHANGES = [
    'added',
    'rate',
    'code',
    'place',
    'may-bring-in',
    'active',
    'ended',
    'earning-ended',
    'removed',
    'paid',
] as const;
export type AffiliateChangeKind = (typeof AFFILIATE_CHANGES)[number];
/* One thing as it was, or as it became; only the field its kind is about. */
export type AffiliateChangeValue = {
    bps?: number;
    code?: string;
    parentId?: string | null;
    on?: boolean;
    /* What was paid out, by currency, in its smallest unit. */
    paid?: Record<string, number>;
    /* What came off in it for orders refunded since they were paid out. */
    off?: Record<string, number>;
};

/*
 * Who changed what about an affiliate, and when: rates, codes, places, and each payout. It outlives
 * the affiliate, so no foreign key to them. An order paid before a change and reported after it is split as these
 * rows say it stood then.
 */
export const affiliateChanges = pgTable(
    'affiliate_changes',
    {
        id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
        affiliateId: uuid('affiliate_id').notNull(),
        affiliateName: text('affiliate_name').notNull(),
        what: text().notNull().$type<AffiliateChangeKind>(),
        before: jsonb().$type<AffiliateChangeValue>(),
        after: jsonb().$type<AffiliateChangeValue>(),
        // `system`: an account's deletion.
        actorRole: text('actor_role').notNull().$type<'operator' | 'above' | 'self' | 'system'>(),
        actorUserId: uuid('actor_user_id').references(() => users.id, { onDelete: 'set null' }),
        // Taken once the tree is held, and one for everything a change does: an order paid at any
        // moment finds all of it done or none (chainOf).
        at: timestamp({ withTimezone: true })
            .notNull()
            .default(sql`clock_timestamp()`),
    },
    (table) => [
        index('affiliate_changes_affiliate_idx').on(table.affiliateId, table.what, table.at),
        index('affiliate_changes_actor_idx').on(table.actorUserId),
        check(
            'affiliate_changes_valid',
            sql`${table.what} in (${sql.raw(AFFILIATE_CHANGES.map((what) => `'${what}'`).join(', '))}) and ${table.actorRole} in ('operator', 'above', 'self', 'system')`,
        ),
    ],
);

/*
 * Who a person arrived through. One row per referred account, written once at sign-up. It stays
 * when that person or affiliate goes, naming nobody: `referrer_user_id` or `affiliate_id` goes
 * null, and an account's deletion clears its invite code from the row (deleteAccount).
 */
export const referrals = pgTable(
    'referrals',
    {
        id: uuid().defaultRandom().primaryKey(),
        referredUserId: uuid('referred_user_id')
            .notNull()
            .unique()
            .references(() => users.id, { onDelete: 'cascade' }),
        kind: text().notNull().$type<'user' | 'affiliate'>(),
        referrerUserId: uuid('referrer_user_id').references(() => users.id, {
            onDelete: 'set null',
        }),
        affiliateId: uuid('affiliate_id').references(() => affiliates.id, { onDelete: 'set null' }),
        code: text(),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        index('referrals_referrer_idx').on(table.referrerUserId),
        index('referrals_affiliate_idx').on(table.affiliateId),
        check(
            'referrals_kind',
            // Never both, and a code beside whoever is named. Neither: they have gone.
            sql`((${table.kind} = 'user' and ${table.affiliateId} is null) or (${table.kind} = 'affiliate' and ${table.referrerUserId} is null)) and (${table.code} is not null or (${table.referrerUserId} is null and ${table.affiliateId} is null))`,
        ),
    ],
);

// Storage granted for a referral, to either side; the entitlement is what the allowance reads.
export const referralRewards = pgTable(
    'referral_rewards',
    {
        id: uuid().defaultRandom().primaryKey(),
        referralId: uuid('referral_id')
            .notNull()
            .references(() => referrals.id, { onDelete: 'cascade' }),
        userId: uuid('user_id')
            .notNull()
            .references(() => users.id, { onDelete: 'cascade' }),
        side: text().notNull().$type<'referrer' | 'referred' | 'referrer-paid'>(),
        quotaBytes: bigint('quota_bytes', { mode: 'bigint' }).notNull(),
        entitlementId: uuid('entitlement_id').references(() => storageEntitlements.id, {
            onDelete: 'set null',
        }),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        index('referral_rewards_user_idx').on(table.userId),
        index('referral_rewards_referral_idx').on(table.referralId),
    ],
);

/*
 * Commission owed for one paid order: a row for the seller (`depth` 0), and one for each affiliate
 * above them, whose parts add up to the top one's commission. One row an order and depth, and
 * recordEarning writes an order's rows together or not at all, so a replayed webhook pays nothing.
 */
export const affiliateEarnings = pgTable(
    'affiliate_earnings',
    {
        id: uuid().defaultRandom().primaryKey(),
        affiliateId: uuid('affiliate_id')
            .notNull()
            .references(() => affiliates.id, { onDelete: 'cascade' }),
        orderId: text('order_id').notNull(),
        depth: integer().notNull().default(0),
        /*
         * Who sold the order: whose customer it was. Said on every part, since the seller's own is
         * not there where their earning had ended. Null on a row from before it was kept: the seller
         * is whoever has the order's part of depth 0.
         */
        sellerId: uuid('seller_id'),
        userId: uuid('user_id').references(() => users.id, { onDelete: 'set null' }),
        currency: text().notNull(),
        // Minor units, as the provider reports them.
        netAmount: integer('net_amount').notNull(),
        // This affiliate's own part, and the rate they had when the order was paid.
        commissionAmount: integer('commission_amount').notNull(),
        rateBps: integer('rate_bps'),
        // When the customer paid the order, as the provider says: its refund window starts there.
        orderPaidAt: timestamp('order_paid_at', { withTimezone: true }).defaultNow().notNull(),
        // When this commission was paid out.
        paidAt: timestamp('paid_at', { withTimezone: true }),
        // The payout it was part of: that record says who marked it, and how much it was in all.
        // Null on one paid out before payouts were written down.
        payoutId: bigint('payout_id', { mode: 'number' }).references(() => affiliateChanges.id),
        /*
         * What was paid out of it, up to the last payout that took it in: that is less than the
         * commission where part of the order had gone back, and less again after a payout that a later
         * refund came off. Null on one paid out: all of it (from before this was kept).
         */
        paidAmount: integer('paid_amount'),
        // That last payout, where it was a later one than `paid_at`.
        settledAt: timestamp('settled_at', { withTimezone: true }),
        /*
         * Written by versions before refunds came off commissions by themselves: its order was
         * refunded whole after this was paid out, and an operator was told to settle it with the
         * affiliate. Such a one counts as settled (affiliate-due.ts).
         */
        orderRefundedAt: timestamp('order_refunded_at', { withTimezone: true }),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        index('affiliate_earnings_affiliate_idx').on(table.affiliateId),
        index('affiliate_earnings_payout_idx').on(table.payoutId),
        unique('affiliate_earnings_order_key').on(table.orderId, table.depth),
        check(
            'affiliate_earnings_part',
            sql`${table.depth} between 0 and 2 and ${table.commissionAmount} >= 0`,
        ),
        check(
            'affiliate_earnings_paid',
            sql`${table.paidAmount} between 0 and ${table.commissionAmount} and (${table.paidAt} is not null or (${table.paidAmount} is null and ${table.settledAt} is null))`,
        ),
    ],
);

/*
 * Whose code a customer used, and when: a row for each order that carried an affiliate's discount,
 * one of nothing to pay too, which records no earning. The provider takes a discount that has run
 * out off the subscription, and the renewals after that say nothing of it: they are of whoever's
 * code the customer used last before. Read only where neither the order's discount nor a sign-up
 * names an affiliate. No attribution of a sign-up (`referrals`): it offers no discount at a later
 * checkout. Written once and never changed; it goes with the account.
 */
export const affiliateCustomers = pgTable(
    'affiliate_customers',
    {
        orderId: text('order_id').primaryKey(),
        userId: uuid('user_id')
            .notNull()
            .references(() => users.id, { onDelete: 'cascade' }),
        affiliateId: uuid('affiliate_id')
            .notNull()
            .references(() => affiliates.id, { onDelete: 'cascade' }),
        // When the customer paid it, as the provider says; else when it was first delivered.
        orderPaidAt: timestamp('order_paid_at', { withTimezone: true }).notNull(),
    },
    (table) => [
        index('affiliate_customers_user_idx').on(table.userId, table.orderPaidAt),
        index('affiliate_customers_affiliate_idx').on(table.affiliateId),
    ],
);

/*
 * Orders that earn nobody anything, whatever is delivered later: `refunded`, one HushOS refunds
 * whole (withdrawEarning); `own`, one paid by somebody in the seller's own chain, who may be
 * linked to no affiliate any more when it is delivered again; and `by-hand`, one whose seller was
 * removed while it was paid, which an operator was told to pay. recordEarning checks and writes it
 * under the order's lock. Ids only: no amount, account or affiliate.
 */
export const affiliateWithdrawnOrders = pgTable(
    'affiliate_withdrawn_orders',
    {
        orderId: text('order_id').primaryKey(),
        reason: text().notNull().default('refunded').$type<'refunded' | 'own' | 'by-hand'>(),
        /*
         * Whose order it was, as far as anybody was known to earn from it: no earning says so any
         * more, and an affiliate who had one isn't unused.
         */
        affiliateIds: uuid('affiliate_ids')
            .array()
            .notNull()
            .default(sql`'{}'`),
        createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
    },
    (table) => [
        check(
            'affiliate_withdrawn_orders_reason',
            sql`${table.reason} in ('refunded', 'own', 'by-hand')`,
        ),
    ],
);
