import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { SignupIntent } from '@hushos/auth/protocol';
import type * as HushosDb from '@hushos/db';
import type * as PolarSdk from '@polar-sh/sdk/2026-10';
import type { AffiliateInput } from './api';
import type { EndPersonalPlanJob } from './endings';
import { PolarClientError } from '@polar-sh/sdk';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { familyPlaces } from './protocol';
import { elsewhere } from '../../db/test/one-connection';

/*
 * Runs the billing server against the test database with Polar's client
 * replaced by an in-memory fake. Webhook signatures are real: the payload is
 * signed the way Polar signs it, so the verification path is exercised.
 */
process.env.APP_ORIGIN = 'http://localhost:5173';
process.env.BILLING_PROVIDER = 'polar';
process.env.POLAR_ENVIRONMENT = 'sandbox';
process.env.POLAR_ACCESS_TOKEN = 'polar_oat_test';
const SECRET_BYTES = Buffer.from('0123456789abcdef0123456789abcdef');
process.env.POLAR_WEBHOOK_SECRET = `whsec_${SECRET_BYTES.toString('base64')}`;
process.env.BILLING_GRACE_DAYS = '3';
process.env.GROUPS_ENABLED = 'true';

const GIB = 1_073_741_824n;
const DAY = 24 * 60 * 60 * 1000;
const PRO = '11111111-aaaa-4aaa-8aaa-111111111111';
const MAX = '22222222-aaaa-4aaa-8aaa-222222222222';
const FAMILY = '55555555-aaaa-4aaa-8aaa-555555555555';
const FAMILY_POOL = 2048n * GIB;
/* The three tiers (owner, 2026-10-18): four included, then 1.50 a member, the same on each. */
const PLUS = 'b1111111-aaaa-4aaa-8aaa-b11111111111';
const PRO_FAMILY = 'b2222222-aaaa-4aaa-8aaa-b22222222222';
const MAX_FAMILY = 'b3333333-aaaa-4aaa-8aaa-b33333333333';
const PRO_YEARLY = 'b4444444-aaaa-4aaa-8aaa-b44444444444';
const PLUS_POOL = 800n * GIB;
const MAX_POOL = 4096n * GIB;

type FakeSubscription = {
    id: string;
    status: string;
    product_id: string;
    recurring_interval: 'month' | 'year';
    amount: number;
    currency: string;
    current_period_start?: string;
    current_period_end: string;
    cancel_at_period_end: boolean;
    ended_at?: string | null;
    /* When Polar made it: an `incomplete` one younger than a day is a checkout still waiting. */
    created_at?: string;
    units?: number | null;
    pending_update?: {
        units: number | null;
        product_id?: string | null;
        applies_at: string;
    } | null;
};

/* A customer at the fake Polar; a team one has members (external ids), its owner first. */
type FakeCustomer = {
    id: string;
    subscriptions: FakeSubscription[];
    type?: 'individual' | 'team';
    members?: string[];
    metadata?: Record<string, string>;
    name?: string | null;
};

/* The state of the fake Polar organisation, mutated by tests. */
const polar = {
    products: [
        product(PRO, 'Pro (monthly)', 'month', { usd: 1000, inr: 79900 }, 500n * GIB, {
            hushos_recommended: 'true',
        }),
        product(MAX, 'Max (yearly)', 'year', { usd: 14400 }, 1024n * GIB),
        product(
            '33333333-aaaa-4aaa-8aaa-333333333333',
            'Not a plan',
            'month',
            { usd: 100 },
            0n,
            {},
            false,
        ),
        // Priced only in a currency that is not the organisation's default: never a plan.
        product(
            '44444444-aaaa-4aaa-8aaa-444444444444',
            'Euro only',
            'month',
            { eur: 900 },
            100n * GIB,
        ),
        // Family plans: unit amounts come back as decimal strings (spike E2).
        familyProduct(FAMILY, 'Family (monthly)', {
            usd: { base: 1500, perMember: '200' },
            eur: { base: 1500, perMember: '200.000000000000' },
        }),
        // EUR includes five while USD includes six: a smaller family sold in EUR (spike E2).
        familyProduct('66666666-aaaa-4aaa-8aaa-666666666666', 'Family mismatch (monthly)', {
            usd: { base: 1500, perMember: '200' },
            eur: { base: 1500, perMember: '200', bound: 5 },
        }),
        // Six included by its metadata and its minimum, but the free tier ends at five.
        familyProduct('77777777-aaaa-4aaa-8aaa-777777777777', 'Family five (monthly)', {
            usd: { base: 1500, perMember: '200', bound: 5, minimum: 6 },
        }),
        // The free tier ends at six, but the minimum lets a checkout buy five.
        familyProduct('88888888-aaaa-4aaa-8aaa-888888888888', 'Family low minimum (monthly)', {
            usd: { base: 1500, perMember: '200', minimum: 5 },
        }),
        // A fraction of a cent cannot be quoted or charged in whole minor units.
        familyProduct('99999999-aaaa-4aaa-8aaa-999999999999', 'Family fraction (monthly)', {
            usd: { base: 1500, perMember: '200.5' },
        }),
        // The Business shape: a pool that grows per member is not a family plan.
        familyProduct(
            'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            'Family per member (monthly)',
            { usd: { base: 1500, perMember: '200' } },
            { quota_bytes_per_member: String(100n * GIB) },
        ),
        // The tiers, listed out of order: the catalogue orders them by pool.
        tierProduct(MAX_FAMILY, 'Family Max (monthly)', 'max', MAX_POOL, {
            usd: 3000,
            eur: 3000,
            gbp: 2400,
            inr: 139900,
        }),
        tierProduct(PLUS, 'Family Plus (monthly)', 'plus', PLUS_POOL, {
            usd: 1000,
            eur: 1000,
            gbp: 800,
            inr: 39900,
        }),
        tierProduct(
            PRO_FAMILY,
            'Family Pro (monthly)',
            'pro',
            FAMILY_POOL,
            { usd: 2000, eur: 2000, gbp: 1600, inr: 79900 },
            { hushos_recommended: 'true' },
        ),
        tierProduct(
            PRO_YEARLY,
            'Family Pro (yearly)',
            'pro',
            FAMILY_POOL,
            { usd: 19200, eur: 19200, gbp: 14400, inr: 780000 },
            { hushos_recommended: 'true' },
            'year',
        ),
        // A tier key HushOS doesn't know: not offered, whatever else it gets right.
        tierProduct(
            'b5555555-aaaa-4aaa-8aaa-b55555555555',
            'Family Mega (monthly)',
            'mega',
            8192n * GIB,
            { usd: 5000 },
        ),
    ],
    customers: new Map<string, FakeCustomer>(),
    subscriptions: new Map<string, FakeSubscription>(),
    discounts: [] as ({ code: string; duration: string } & Record<string, unknown>)[],
    checkouts: [] as Record<string, unknown>[],
    sessions: [] as Record<string, unknown>[],
    /* The body of the 402 the next raise gets, as Polar answers a refused off-session charge. */
    raiseRefusal: null as { error: string; detail: string } | null,
    /*
     * The case the sandbox never showed (spike 8): a raise Polar keeps, with its
     * order left waiting for the bank, whether it answered 402 or 200.
     */
    raiseLeavesOrder: false,
    /*
     * As the sandbox showed (2026-11-04): Polar answers a raise or an upgrade 200 with its order
     * still pending, and charges it this many milliseconds later, with no bank step.
     */
    chargeSettlesInMs: null as number | null,
    /* A raise's change order that Polar makes only this many milliseconds after answering. */
    raiseOrderLagMs: null as number | null,
    /* How long every order listing takes (0: at once). */
    slowOrderReadsMs: 0,
    /* How long Polar takes to answer a change charged now, made at once all the same. */
    slowChangeMs: 0,
    /* The next change charged now is made at Polar, and its answer never reaches HushOS. */
    changeAnswerLost: false,
    /* The timeout HushOS gave the client of its latest call, in seconds (null: none). */
    callTimeoutS: null as number | null,
    /* How many scheduled cuts (next_period) fail before Polar takes one again. */
    cutFailures: 0,
    /* Runs once as Polar takes the next cut: an admission landing mid-flight. */
    beforeCut: null as (() => Promise<void>) | null,
    /* Discounts cannot be read (a token without discounts:read, an outage). */
    discountsFail: false,
    /* How long each page of discounts takes, by the clock alone: the test waits for none of it. */
    slowDiscountsMs: 0,
    /* Orders cannot be read (a token without orders:read, an outage). */
    ordersFail: false,
    /* Runs once as Polar takes the next product change: an admission landing mid-flight. */
    beforeProductChange: null as (() => Promise<void>) | null,
    /* Runs once as Polar takes the next raise: an upgrade landing mid-flight. */
    beforeRaise: null as (() => Promise<void>) | null,
    /* Runs once as Polar takes the next new discount: a sign-up landing mid-enrolment. */
    beforeDiscountCreate: null as (() => Promise<void>) | null,
    /* Runs once as Polar takes the next discount deletion: an order landing mid-removal. */
    beforeDiscountDelete: null as (() => Promise<void>) | null,
    beforeDiscountUpdate: null as (() => Promise<void>) | null,
    /* Polar takes a change of a discount and leaves its end date where it was. */
    ignoresDiscountEnd: false,
    /* Runs once just after the next subscription read: a change landing behind it. */
    afterGet: null as (() => void | Promise<void>) | null,
    /*
     * A Polar that answers 200 to a scheduled product change and keeps none of it: a
     * pending update HushOS can never see settle, to prove re-issues don't repeat.
     */
    ignoresMoves: false,
    orders: [] as {
        id: string;
        subscription_id: string;
        status: string;
        due_amount: number;
        created_at: string;
        /* The plan the order bills: a raise's is the product it was made on (spike 8). */
        product_id?: string | null;
        billing_reason?: string;
        refunded_amount?: number;
        net_amount?: number;
        /* Sales tax on top of `net_amount`; never part of what HushOS refunds. */
        tax_amount?: number;
        /* Customer balance Polar applied: negative when a credit paid part of the order. */
        applied_balance_amount?: number;
        currency?: string;
        /* Polar leaves it null on change orders (sandbox, 2026-11-04). */
        units?: number | null;
        /* The discount it used: an affiliate's code earns them its commission. */
        discount_id?: string | null;
        /* Made, but not listed yet (Polar's listing lagging the change). */
        hidden?: boolean;
    }[],
    /* Refunds Polar holds, as its refunds API lists them. */
    refunds: [] as {
        id: string;
        order_id: string;
        amount: number;
        status: 'pending' | 'succeeded' | 'failed' | 'canceled';
        metadata: Record<string, string | number | boolean>;
        created_at: string;
        comment?: string | null;
    }[],
    /* How many refund calls fail (503) before Polar takes one again. */
    refundFailures: 0,
    /* How many refund calls Polar refuses outright (422) before it takes one. */
    refundRefusals: 0,
    /*
     * The next refund call times out and Polar makes nothing yet; it makes it later, when the
     * test calls `lateRefund` (Polar committing a timed-out request after the fact).
     */
    refundLandsLate: false,
    lateRefund: null as (() => void) | null,
    /* The next refund call is made at Polar but its answer is lost (a timeout). */
    refundAnswerLost: false,
    /*
     * The next refund call errors after the card was refunded, and Polar records that
     * refund without the metadata HushOS sent (a refund it learned of from Stripe).
     */
    refundErrorsAfterStripe: false,
    /* Run once right after the next refund is made at Polar. */
    afterRefundCreate: null as null | (() => Promise<void>),
    /* Each refunds call waits this long, so two runs can interleave. */
    refundLatencyMs: 0,
    /* Awaited once inside the next refunds listing: a run that stalls there. */
    onRefundList: null as (() => Promise<void>) | null,
    /*
     * Orders older than this many days can't be refunded: Stripe refuses the charge and Polar
     * re-raises it, which reaches HushOS as a 500. Neither documents such a window for cards;
     * this is how the fake stands for one.
     */
    refundWindowDays: null as number | null,
    /* Orders Polar refuses a refund on, by its error name (RefundsBlocked, RefundDisputedPayment). */
    refusedOrders: new Map<string, string>(),
    /* Orders Polar says are refunded whole, though their refunds don't list it (a lagging listing). */
    refundedAlreadyOrders: new Set<string>(),
    /* The status Polar gives a new refund. */
    refundStatus: 'succeeded' as 'pending' | 'succeeded' | 'failed',
    /* The refunds API can't be read (a token without `refunds:read`). */
    refundsUnreadable: false,
    /* When Polar's clock says a revoke happened; now if null. */
    revokeAt: null as string | null,
    /* The next revoke is made at Polar but its answer is lost (a timeout). */
    revokeAnswerLost: false,
    /* The next revoke times out before Polar makes it: nothing changes there. */
    revokeTimesOut: false,
    /* Revokes Polar refuses for a subscription, by its id (status and error name). */
    revokeRefusals: new Map<string, { status: number; error: string }>(),
    /* How many revokes fail (503, nothing changed) before Polar takes one. */
    revokeFailures: 0,
    /* Setting a plan to end (or not) fails this many times with a 503 first. */
    cancelFailures: 0,
    /* Run inside the next call that sets a plan to end, before Polar keeps it. */
    beforeCancel: null as null | (() => Promise<void>),
    /*
     * Setting a plan to end is answered with this status and error name while set: 403
     * `InactiveSubscription` (a past-due plan), 409 `SubscriptionLocked` (a renewal under way).
     */
    cancelRefusal: null as null | { status: number; error: string },
    /* The next set-to-end is kept at Polar but its answer is lost (a timeout). */
    cancelAnswerLost: false,
    /* Every customer-state and subscription call is refused with a 401 (a revoked token). */
    unauthorized: false,
    /*
     * The customer state lists `unpaid`, `incomplete` and `paused` plans among its active
     * subscriptions too: the reading of Polar's docs ("active subscriptions") that its SDK's
     * types (`active` or `trialing`) rule out, kept so HushOS is right either way.
     */
    stateListsLapsed: false,
    /* Listing a customer's subscriptions fails with this status (404, 429, 503) while set. */
    listFailure: null as number | null,
    /* How many checkouts Polar fails to make (503) before it makes one. */
    checkoutFailures: 0,
    /* Each checkout's status at Polar: open, expired, confirmed, succeeded, failed. */
    checkoutStatus: new Map<string, string>(),
    /* The next product change's order is made but not listed yet. */
    ordersLag: false,
    /* Each family subscription's checkout order (kept apart so tests can index `orders`). */
    checkoutOrders: [] as {
        id: string;
        subscription_id: string;
        status: string;
        due_amount: number;
        created_at: string;
        product_id: string;
        billing_reason: string;
        refunded_amount?: number;
        net_amount?: number;
        hidden?: boolean;
    }[],
    calls: [] as string[],
};

function familyProduct(
    id: string,
    name: string,
    prices: Record<string, { base: number; perMember: string; bound?: number; minimum?: number }>,
    extra: Record<string, string> = {},
) {
    return {
        id,
        name,
        description: null,
        is_recurring: true,
        is_archived: false,
        recurring_interval: 'month' as const,
        metadata: {
            hushos_plan: 'family',
            hushos_group_kind: 'family',
            quota_bytes: FAMILY_POOL.toString(),
            included_members: '6',
            ...extra,
        },
        prices: Object.entries(prices).flatMap(([currency, price]) => [
            {
                amount_type: 'fixed',
                price_amount: price.base,
                price_currency: currency,
                is_archived: false,
            },
            {
                amount_type: 'unit_based',
                price_currency: currency,
                is_archived: false,
                tiers: {
                    type: 'graduated',
                    tiers: [
                        { bound: price.bound ?? 6, unit_amount: '0' },
                        { bound: null, unit_amount: price.perMember },
                    ],
                },
                minimum_units: price.minimum ?? price.bound ?? 6,
                unit_label: null,
                maximum_units: null,
            },
        ]),
    };
}

/*
 * A family tier as seed.ts makes it: four included, then 150 a member (1.50
 * USD, EUR; 1.20 GBP; 59 INR), ten times that on a yearly product, whose base
 * is passed at its own yearly price.
 */
function tierProduct(
    id: string,
    name: string,
    tier: string,
    pool: bigint,
    base: Record<string, number>,
    extra: Record<string, string> = {},
    interval: 'month' | 'year' = 'month',
) {
    const perMember: Record<string, number> = { usd: 150, eur: 150, gbp: 120, inr: 5900 };
    const factor = interval === 'year' ? 10 : 1;
    const made = familyProduct(
        id,
        name,
        Object.fromEntries(
            Object.entries(base).map(([currency, amount]) => [
                currency,
                { base: amount, perMember: String(perMember[currency]! * factor), bound: 4 },
            ]),
        ),
        { hushos_tier: tier, included_members: '4', quota_bytes: pool.toString(), ...extra },
    );
    return { ...made, recurring_interval: interval };
}

/* What a family pays a period on `productId` at `units` places, in `currency`, as Polar bills it. */
function planAmount(productId: string, units: number, currency: string) {
    const found = polar.products.find((candidate) => candidate.id === productId);
    const prices = (found?.prices ?? []) as Record<string, unknown>[];
    const base = prices.find(
        (price) => price.amount_type === 'fixed' && price.price_currency === currency,
    )?.price_amount as number;
    const unit = prices.find(
        (price) => price.amount_type === 'unit_based' && price.price_currency === currency,
    ) as { tiers: { tiers: { bound: number | null; unit_amount: string }[] } } | undefined;
    const [free, paid] = unit?.tiers.tiers ?? [];
    return base + Number(paid?.unit_amount ?? 0) * Math.max(0, units - (free?.bound ?? 0));
}

/* The unit price's minimum in the subscription's currency, which Polar enforces on cuts. */
function minimumUnits(subscription: FakeSubscription) {
    const found = polar.products.find((candidate) => candidate.id === subscription.product_id);
    const unit = (found?.prices as Record<string, unknown>[] | undefined)?.find(
        (price) =>
            price.amount_type === 'unit_based' && price.price_currency === subscription.currency,
    );
    return (unit?.minimum_units as number | undefined) ?? 1;
}

function product(
    id: string,
    name: string,
    interval: 'month' | 'year',
    amounts: Record<string, number>,
    quota: bigint,
    extra: Record<string, string> = {},
    plan = true,
) {
    return {
        id,
        name,
        description: null,
        is_recurring: true,
        is_archived: false,
        recurring_interval: interval,
        metadata: plan
            ? { hushos_plan: name.toLowerCase(), quota_bytes: quota.toString(), ...extra }
            : {},
        prices: Object.entries(amounts).map(([currency, amount]) => ({
            amount_type: 'fixed',
            price_amount: amount,
            price_currency: currency,
            is_archived: false,
        })),
    };
}

function notFound() {
    const error = new PolarClientError(404, { error: 'ResourceNotFound' });
    return error;
}

/* Orders as Polar lists them: sorted newest first and cut to `limit` when asked to be. */
function newestFirst<T extends { created_at: string }>(
    query: { sorting?: string[]; limit?: number },
    orders: T[],
) {
    if (!query.sorting?.includes('-created_at')) return orders;
    const sorted = [...orders].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    return query.limit ? sorted.slice(0, query.limit) : sorted;
}

/* An order Polar charges a moment after answering for it (chargeSettlesInMs; Infinity, never). */
function chargeLater(order: { status: string; due_amount: number }) {
    if (!Number.isFinite(polar.chargeSettlesInMs)) return;
    setTimeout(() => {
        order.status = 'paid';
        order.due_amount = 0;
    }, polar.chargeSettlesInMs!);
}

/* What Polar does with a subscription update (fakeClient.subscriptions.update answers it). */
async function applySubscriptionUpdate(id: string, body: Record<string, unknown>) {
    polar.calls.push(`subscriptions.update:${id}:${JSON.stringify(body)}`);
    if (polar.unauthorized) throw new PolarClientError(401, { error: 'Unauthorized' });
    const subscription = polar.subscriptions.get(id);
    if (!subscription) throw notFound();
    if ('pending_update' in body && body.pending_update === null) {
        subscription.pending_update = null;
        return structuredClone(subscription);
    }
    // Spike 8, T1: a product change and units in one call are refused.
    if (typeof body.product_id === 'string' && typeof body.units === 'number')
        throw new PolarClientError(422, { error: 'HTTPValidationError' });
    // A product change keeps `units` (unit to unit, spike 1); a plan set to end refuses it.
    if (typeof body.product_id === 'string') {
        if (subscription.cancel_at_period_end)
            throw new PolarClientError(403, { error: 'AlreadyCanceledSubscription' });
        const hook = polar.beforeProductChange;
        polar.beforeProductChange = null;
        polar.beforeRaise = null;
        polar.afterGet = null;
        await hook?.();
        // T1: a scheduled change overwrites only its own part of the pending update.
        if (body.proration_behavior === 'next_period') {
            if (polar.ignoresMoves) return structuredClone(subscription);
            subscription.pending_update = {
                units: subscription.pending_update?.units ?? null,
                product_id: body.product_id,
                applies_at: subscription.current_period_end,
            };
            return structuredClone(subscription);
        }
        // A refused charge changes nothing (T2, 0341), unless the change is kept with
        // its order waiting (raiseLeavesOrder), the case the sandbox never showed.
        if (polar.raiseRefusal && !polar.raiseLeavesOrder)
            throw new PolarClientError(402, polar.raiseRefusal);
        // Every immediate change is its own `subscription_update` order, charged at once,
        // or left waiting.
        const settling = polar.chargeSettlesInMs !== null && !polar.raiseLeavesOrder;
        const change = {
            id: `order_${polar.orders.length + 1}`,
            subscription_id: id,
            status: polar.raiseLeavesOrder || settling ? 'pending' : 'paid',
            due_amount: polar.raiseLeavesOrder || settling ? 1000 : 0,
            created_at: new Date().toISOString(),
            product_id: body.product_id,
            billing_reason: 'subscription_update',
            hidden: polar.ordersLag,
        };
        polar.orders.push(change);
        if (settling) chargeLater(change);
        // T1: an immediate product change drops the whole pending update.
        subscription.product_id = body.product_id;
        subscription.amount = planAmount(
            body.product_id,
            subscription.units ?? 0,
            subscription.currency,
        );
        subscription.pending_update = null;
        if (polar.raiseRefusal) throw new PolarClientError(402, polar.raiseRefusal);
        return structuredClone(subscription);
    }
    if (typeof body.units === 'number') {
        if (subscription.cancel_at_period_end)
            throw new PolarClientError(403, { error: 'AlreadyCanceledSubscription' });
        if (body.units < minimumUnits(subscription))
            throw new PolarClientError(422, { error: 'BelowMinimumUnits' });
        if (body.proration_behavior === 'next_period') {
            if (polar.cutFailures > 0) {
                polar.cutFailures -= 1;
                throw new PolarClientError(503, { error: 'ServiceUnavailable' });
            }
            const hook = polar.beforeCut;
            polar.beforeCut = null;
            await hook?.();
            subscription.pending_update = {
                units: body.units,
                product_id: subscription.pending_update?.product_id ?? null,
                applies_at: subscription.current_period_end,
            };
            return structuredClone(subscription);
        }
        const raise = body.units > (subscription.units ?? 0);
        if (raise) {
            const hook = polar.beforeRaise;
            polar.beforeRaise = null;
            await hook?.();
        }
        // T1: an immediate raise drops only the pending units; a scheduled move survives.
        const dropUnits = () => {
            const product = subscription.pending_update?.product_id ?? null;
            subscription.pending_update = product
                ? {
                      units: null,
                      product_id: product,
                      applies_at: subscription.current_period_end,
                  }
                : null;
        };
        if (raise && polar.raiseLeavesOrder) {
            subscription.units = body.units;
            dropUnits();
            polar.orders.push({
                id: `order_${polar.orders.length + 1}`,
                subscription_id: id,
                status: 'pending',
                due_amount: 235,
                created_at: new Date().toISOString(),
                product_id: subscription.product_id,
                billing_reason: 'subscription_update',
            });
        }
        if (raise && polar.raiseRefusal) throw new PolarClientError(402, polar.raiseRefusal);
        // A raise Polar takes makes its own change order (spike E8, 3184: paid at once, no
        // places on it), or one charged a moment later (chargeSettlesInMs), made a moment
        // after the answer (raiseOrderLagMs).
        if (raise && !polar.raiseLeavesOrder) {
            const settling = polar.chargeSettlesInMs !== null;
            const product = subscription.product_id;
            // This test's orders, even if the order lands after the test has ended.
            const orders = polar.orders;
            const place = () => {
                const order = {
                    id: `order_${orders.length + 1}`,
                    subscription_id: id,
                    status: settling ? 'pending' : 'paid',
                    due_amount: settling ? 235 : 0,
                    created_at: new Date().toISOString(),
                    product_id: product,
                    billing_reason: 'subscription_update',
                    units: null,
                };
                orders.push(order);
                if (settling) chargeLater(order);
            };
            if (polar.raiseOrderLagMs === null) place();
            else setTimeout(place, polar.raiseOrderLagMs);
        }
        subscription.units = body.units;
        dropUnits();
        return structuredClone(subscription);
    }
    if (typeof body.cancel_at_period_end === 'boolean') {
        if (polar.cancelFailures > 0) {
            polar.cancelFailures -= 1;
            throw new PolarClientError(503, { error: 'ServiceUnavailable' });
        }
        if (polar.cancelRefusal)
            throw new PolarClientError(polar.cancelRefusal.status, {
                error: polar.cancelRefusal.error,
                detail: 'Refused.',
            });
        const hook = polar.beforeCancel;
        polar.beforeCancel = null;
        await hook?.();
        subscription.cancel_at_period_end = body.cancel_at_period_end;
        if (polar.cancelAnswerLost) {
            polar.cancelAnswerLost = false;
            throw new Error('The request timed out.');
        }
    }
    return structuredClone(subscription);
}

const fakeClient = {
    products: {
        async *iterList() {
            polar.calls.push('products.iterList');
            for (const item of polar.products) yield item;
        },
    },
    customers: {
        async getStateExternal(externalId: string) {
            polar.calls.push(`customers.getStateExternal:${externalId}`);
            if (polar.unauthorized) throw new PolarClientError(401, { error: 'Unauthorized' });
            const customer = polar.customers.get(externalId);
            if (!customer) throw notFound();
            return {
                id: customer.id,
                external_id: externalId,
                active_subscriptions: customer.subscriptions.filter(
                    (s) =>
                        ['active', 'trialing'].includes(s.status) ||
                        (polar.stateListsLapsed &&
                            !s.ended_at &&
                            ['unpaid', 'incomplete', 'paused'].includes(s.status)),
                ),
                granted_benefits: [],
                active_meters: [],
            };
        },
        async deleteExternal(externalId: string) {
            polar.calls.push(`customers.deleteExternal:${externalId}`);
            polar.customers.delete(externalId);
        },
        // External ids are unique per organisation, as at Polar.
        async create(body: {
            type: 'team';
            external_id: string;
            name?: string;
            owner: { email: string; external_id: string };
            metadata: Record<string, string>;
        }) {
            polar.calls.push(`customers.create:${body.external_id}`);
            if (polar.customers.has(body.external_id))
                throw new PolarClientError(422, { error: 'HTTPValidationError' });
            const customer: FakeCustomer = {
                id: `cus_${polar.customers.size + 1}`,
                type: body.type,
                name: body.name ?? null,
                members: [body.owner.external_id],
                metadata: body.metadata,
                subscriptions: [],
            };
            polar.customers.set(body.external_id, customer);
            return { id: customer.id, type: body.type, metadata: body.metadata };
        },
        async updateExternal(externalId: string, body: { metadata?: Record<string, string> }) {
            polar.calls.push(`customers.updateExternal:${externalId}`);
            const customer = polar.customers.get(externalId);
            if (!customer) throw notFound();
            if (body.metadata) customer.metadata = body.metadata;
            return { id: customer.id, type: customer.type, metadata: customer.metadata ?? {} };
        },
        // A team customer's members, owner first; promoting one demotes the owner (spike 3).
        members: {
            async createExternal(externalId: string, body: { external_id: string; role: string }) {
                polar.calls.push(`members.createExternal:${externalId}:${body.external_id}`);
                const customer = polar.customers.get(externalId);
                if (!customer) throw notFound();
                if (customer.members?.includes(body.external_id))
                    throw new PolarClientError(409, { error: 'MemberAlreadyExists' });
                customer.members = [...(customer.members ?? []), body.external_id];
                return { external_id: body.external_id, role: body.role };
            },
            async updateExternal(externalId: string, memberId: string, body: { role?: string }) {
                polar.calls.push(`members.updateExternal:${externalId}:${memberId}:${body.role}`);
                const customer = polar.customers.get(externalId);
                if (!customer?.members?.includes(memberId)) throw notFound();
                if (body.role === 'owner')
                    customer.members = [
                        memberId,
                        ...customer.members.filter((m) => m !== memberId),
                    ];
                return { external_id: memberId, role: body.role };
            },
            async deleteExternal(externalId: string, memberId: string) {
                polar.calls.push(`members.deleteExternal:${externalId}:${memberId}`);
                const customer = polar.customers.get(externalId);
                if (!customer?.members?.includes(memberId)) throw notFound();
                customer.members = customer.members.filter((m) => m !== memberId);
            },
        },
        async getExternal(externalId: string) {
            polar.calls.push(`customers.getExternal:${externalId}`);
            const customer = polar.customers.get(externalId);
            if (!customer) throw notFound();
            return { id: customer.id, type: customer.type, metadata: customer.metadata ?? {} };
        },
    },
    // As the sandbox answered (spike E1): a team customer's session needs one of its members.
    customerSessions: {
        async create(body: { external_customer_id: string; external_member_id?: string | null }) {
            polar.calls.push(`customerSessions.create:${body.external_customer_id}`);
            polar.sessions.push(body);
            const customer = polar.customers.get(body.external_customer_id);
            if (!customer) throw notFound();
            if (customer.type === 'team') {
                if (!body.external_member_id)
                    throw new PolarClientError(422, {
                        detail: 'member_id is required for team customers.',
                    });
                if (!customer.members?.includes(body.external_member_id))
                    throw new PolarClientError(422, {
                        detail: 'Member does not exist for this customer.',
                    });
            }
            return {
                customer_portal_url: `https://polar.test/portal/${customer.id}/${body.external_member_id ?? 'self'}`,
            };
        },
    },
    discounts: {
        async create(body: { code: string; basis_points: number; duration: string }) {
            polar.calls.push(`discounts.create:${body.code}`);
            const hook = polar.beforeDiscountCreate;
            polar.beforeDiscountCreate = null;
            // Asked with every slug and code held, in that transaction.
            if (hook) await elsewhere(hook);
            // The id is minted from the first code and never changes, however the code does.
            const id = `disc_${body.code.toLowerCase()}`;
            polar.discounts.push({ id, ...body });
            return { id, ...body };
        },
        // A code another discount already has is refused, as Polar does.
        async update(id: string, body: { code?: string } & Record<string, unknown>) {
            polar.calls.push(`discounts.update:${id}`);
            const hook = polar.beforeDiscountUpdate;
            polar.beforeDiscountUpdate = null;
            // Asked under the affiliate's lock, in its transaction.
            if (hook) await elsewhere(hook);
            const discount = polar.discounts.find((d) => d.id === id);
            if (!discount) throw new PolarClientError(404, { error: 'ResourceNotFound' });
            if (body.code && polar.discounts.some((d) => d !== discount && d.code === body.code))
                throw new PolarClientError(422, { error: 'HTTPValidationError' });
            const { ends_at } = discount;
            Object.assign(discount, body);
            if (polar.ignoresDiscountEnd) discount.ends_at = ends_at;
            return { id, ...discount };
        },
        async delete(id: string) {
            polar.calls.push(`discounts.delete:${id}`);
            const hook = polar.beforeDiscountDelete;
            polar.beforeDiscountDelete = null;
            // Asked under the affiliate's lock, in its transaction.
            if (hook) await elsewhere(hook);
            const index = polar.discounts.findIndex((d) => d.id === id);
            if (index < 0) throw new PolarClientError(404, { error: 'ResourceNotFound' });
            polar.discounts.splice(index, 1);
        },
        async get(id: string) {
            polar.calls.push(`discounts.get:${id}`);
            if (polar.discountsFail) throw new Error('Polar is down');
            const discount = polar.discounts.find((d) => d.id === id);
            if (!discount) throw new PolarClientError(404, { error: 'ResourceNotFound' });
            return { redemptions_count: 0, ...discount };
        },
        // Polar's search matches name or code loosely; the caller must pick the exact code.
        async list(query: { query?: string | null; page?: number; limit?: number }) {
            polar.calls.push(`discounts.list:${query.query}`);
            if (polar.discountsFail) throw new Error('Polar is down');
            if (polar.slowDiscountsMs) vi.setSystemTime(Date.now() + polar.slowDiscountsMs);
            const needle = (query.query ?? '').toUpperCase();
            const [page, limit] = [query.page ?? 1, query.limit ?? 10];
            const found = polar.discounts.filter((d) => d.code.toUpperCase().includes(needle));
            return {
                items: found.slice((page - 1) * limit, page * limit).map((d) => ({
                    id: `disc_${d.code.toLowerCase()}`,
                    type: 'basis_points' in d ? 'percentage' : 'fixed',
                    name: d.code,
                    starts_at: null,
                    ends_at: null,
                    max_redemptions: null,
                    redemptions_count: 0,
                    products: [],
                    ...d,
                })),
                pagination: {
                    total_count: found.length,
                    max_page: Math.ceil(found.length / limit),
                },
            };
        },
    },
    orders: {
        async list(query: {
            subscription_id?: string;
            external_customer_id?: string;
            status?: string | string[];
            product_id?: string;
            created_after?: string;
            sorting?: string[];
            limit?: number;
        }) {
            polar.calls.push(
                `orders.list:${query.subscription_id ?? `customer:${query.external_customer_id}`}`,
            );
            // Slow, as a Polar under load answers; cut off at the call's timeout, as the SDK does.
            const timeoutMs = (polar.callTimeoutS ?? Number.POSITIVE_INFINITY) * 1000;
            if (polar.slowOrderReadsMs) {
                await new Promise((resolve) =>
                    setTimeout(resolve, Math.min(polar.slowOrderReadsMs, timeoutMs)),
                );
                if (polar.slowOrderReadsMs > timeoutMs)
                    throw new DOMException('The operation timed out.', 'TimeoutError');
            }
            if (polar.ordersFail) throw new PolarClientError(403, { error: 'NotPermitted' });
            // A customer's orders: every one of its subscriptions', ended ones included.
            const ofCustomer = query.external_customer_id
                ? new Set(
                      [...polar.orders, ...polar.checkoutOrders]
                          .map((order) => order.subscription_id)
                          .filter((id) =>
                              (
                                  polar.customers.get(query.external_customer_id!)?.subscriptions ??
                                  []
                              )
                                  .map((sub) => sub.id)
                                  .includes(id),
                          ),
                  )
                : null;
            return {
                // Listed in no particular order unless sorted; a sorted page is Polar's window:
                // the newest `limit` of them.
                items: newestFirst(
                    query,
                    [...polar.checkoutOrders, ...polar.orders]
                        .filter(
                            (order) =>
                                !order.hidden &&
                                (ofCustomer
                                    ? ofCustomer.has(order.subscription_id)
                                    : order.subscription_id === query.subscription_id) &&
                                (!query.status || [query.status].flat().includes(order.status)) &&
                                // `created_after` is taken loosely here: HushOS checks dates itself.
                                (!query.product_id || order.product_id === query.product_id),
                        )
                        // As Polar keeps them: a refunded order stays paid, with its refunds counted;
                        // one refunded whole is marked so. `net_amount` is what it charged.
                        .map((order) => ({
                            billing_reason: 'subscription_update',
                            refunded_amount: 0,
                            net_amount: order.status === 'pending' ? order.due_amount : 1000,
                            // Polar adds sales tax on top of net; HushOS must never refund it.
                            tax_amount: order.status === 'pending' ? 0 : 180,
                            currency: 'usd',
                            ...order,
                            paid: ['paid', 'partially_refunded', 'refunded'].includes(order.status),
                        })),
                ),
                pagination: { total_count: 0, max_page: 1 },
            };
        },
    },
    checkouts: {
        async create(body: Record<string, unknown>) {
            polar.calls.push('checkouts.create');
            if (polar.checkoutFailures > 0) {
                polar.checkoutFailures -= 1;
                throw new PolarClientError(503, { error: 'ServiceUnavailable' });
            }
            polar.checkouts.push(body);
            const id = `chk_${polar.checkouts.length}`;
            polar.checkoutStatus.set(id, 'open');
            return {
                id,
                url: 'https://polar.test/checkout',
                // Polar's checkout sessions last 24 hours (seen in the sandbox).
                expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
            };
        },
        async get(id: string) {
            polar.calls.push(`checkouts.get:${id}`);
            const status = polar.checkoutStatus.get(id);
            if (!status) throw notFound();
            return { id, status };
        },
    },
    subscriptions: {
        // A customer's subscriptions, ended ones included, as Polar lists them.
        // One page, as Polar's SDK answers it: 100 at most.
        async list(query: { external_customer_id?: string }) {
            polar.calls.push(`subscriptions.list:${query.external_customer_id}`);
            if (polar.listFailure !== null)
                throw new PolarClientError(polar.listFailure, { error: 'ListFailed' });
            const customer = query.external_customer_id
                ? polar.customers.get(query.external_customer_id)
                : undefined;
            const all = customer?.subscriptions ?? [];
            return {
                items: all.slice(0, 100).map((sub) => structuredClone(sub)),
                pagination: { total_count: all.length, max_page: Math.ceil(all.length / 100) },
            };
        },
        // Every page.
        async *iterList(query: { external_customer_id?: string }) {
            polar.calls.push(`subscriptions.list:${query.external_customer_id}`);
            if (polar.listFailure !== null)
                throw new PolarClientError(polar.listFailure, { error: 'ListFailed' });
            const customer = query.external_customer_id
                ? polar.customers.get(query.external_customer_id)
                : undefined;
            for (const sub of customer?.subscriptions ?? []) yield structuredClone(sub);
        },
        async get(id: string) {
            polar.calls.push(`subscriptions.get:${id}`);
            if (polar.unauthorized) throw new PolarClientError(401, { error: 'Unauthorized' });
            const subscription = polar.subscriptions.get(id);
            if (!subscription) throw notFound();
            // A copy, as an API answer is: later changes at Polar don't reach it.
            const answer = structuredClone(subscription);
            const hook = polar.afterGet;
            polar.afterGet = null;
            await hook?.();
            return answer;
        },
        /*
         * Polar's quantity rules as the sandbox showed them (spike E3, E8): a cut
         * waits for the period's end and never goes below the minimum; a raise is
         * charged at once and deletes a pending cut; a refused charge (402)
         * leaves everything as it was; a plan set to cancel refuses both (403).
         */
        async update(id: string, body: Record<string, unknown>) {
            // The timeout HushOS gave this call, taken before anything else runs.
            const timeoutMs = (polar.callTimeoutS ?? Number.POSITIVE_INFINITY) * 1000;
            const answer = await applySubscriptionUpdate(id, body);
            // A change charged now that Polar has made, but whose answer is slow (cut off at the
            // call's timeout, as the SDK does) or lost on the way: made at Polar all the same.
            if (body.proration_behavior === 'invoice') {
                if (polar.slowChangeMs) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, Math.min(polar.slowChangeMs, timeoutMs)),
                    );
                    if (polar.slowChangeMs > timeoutMs)
                        throw new DOMException('The operation timed out.', 'TimeoutError');
                }
                if (polar.changeAnswerLost) {
                    polar.changeAnswerLost = false;
                    throw new DOMException('The operation timed out.', 'TimeoutError');
                }
            }
            return answer;
        },
        // Ends it now; one already ended is refused as Polar refuses it (403).
        async revoke(id: string) {
            polar.calls.push(`subscriptions.revoke:${id}`);
            const subscription = polar.subscriptions.get(id);
            if (!subscription) throw notFound();
            const refusal = polar.revokeRefusals.get(id);
            if (refusal) throw new PolarClientError(refusal.status, { error: refusal.error });
            if (polar.revokeTimesOut) {
                polar.revokeTimesOut = false;
                throw new Error('The request timed out.');
            }
            if (polar.revokeFailures > 0) {
                polar.revokeFailures -= 1;
                throw new PolarClientError(503, { error: 'ServiceUnavailable' });
            }
            if (subscription.ended_at)
                throw new PolarClientError(403, {
                    error: 'AlreadyCanceledSubscription',
                    detail: 'This subscription is already revoked.',
                });
            subscription.status = 'canceled';
            subscription.ended_at = polar.revokeAt ?? new Date().toISOString();
            if (polar.revokeAnswerLost) {
                polar.revokeAnswerLost = false;
                throw new Error('The request timed out.');
            }
            return structuredClone(subscription);
        },
    },
    /*
     * Polar's refunds as the reviewer read Polar's code: at most the order's net amount
     * plus the balance applied to it (negative when a credit paid part) less
     * `refunded_amount`, which moves only when a refund succeeds, so pending refunds
     * don't count against it; 403 RefundedAlready once nothing is left. No
     * idempotency: the same call twice makes two refunds.
     */
    refunds: {
        async list(query: { order_id?: string }) {
            polar.calls.push(`refunds.list:${query.order_id}`);
            if (polar.refundsUnreadable) throw new PolarClientError(403, { error: 'NotPermitted' });
            // What Polar held when it answered; the answer may then be slow to arrive.
            const items = polar.refunds
                .filter((refund) => refund.order_id === query.order_id)
                .map((refund) => ({ ...refund }));
            const stall = polar.onRefundList;
            polar.onRefundList = null;
            await stall?.();
            if (polar.refundLatencyMs)
                await new Promise((r) => setTimeout(r, polar.refundLatencyMs));
            return { items, pagination: { total_count: 0, max_page: 1 } };
        },
        async create(body: {
            order_id: string;
            amount: number;
            metadata?: Record<string, string>;
            revoke_benefits?: boolean;
            comment?: string | null;
        }) {
            polar.calls.push(`refunds.create:${body.order_id}:${body.amount}`);
            if (polar.refundLatencyMs)
                await new Promise((r) => setTimeout(r, polar.refundLatencyMs));
            if (polar.refundFailures > 0) {
                polar.refundFailures -= 1;
                throw new PolarClientError(503, { error: 'ServiceUnavailable' });
            }
            if (polar.refundRefusals > 0) {
                polar.refundRefusals -= 1;
                throw new PolarClientError(422, { error: 'HTTPValidationError' });
            }
            const order = polar.orders.find((candidate) => candidate.id === body.order_id);
            if (!order) throw notFound();
            if (polar.refundedAlreadyOrders.has(order.id))
                throw new PolarClientError(403, { error: 'RefundedAlready' });
            const refused = polar.refusedOrders.get(order.id);
            if (refused) throw new PolarClientError(403, { error: refused, detail: refused });
            if (
                polar.refundWindowDays !== null &&
                Date.now() - Date.parse(order.created_at) > polar.refundWindowDays * DAY
            )
                throw new PolarClientError(500, { error: 'InternalServerError' });
            const left =
                (order.net_amount ?? 1000) +
                Math.min(0, order.applied_balance_amount ?? 0) -
                (order.refunded_amount ?? 0);
            if (left <= 0) throw new PolarClientError(403, { error: 'RefundedAlready' });
            if (body.amount < 1 || body.amount > left)
                throw new PolarClientError(422, { error: 'HTTPValidationError' });
            if (polar.refundLandsLate) {
                polar.refundLandsLate = false;
                polar.lateRefund = () => {
                    polar.refunds.push({
                        id: `refund_${polar.refunds.length + 1}`,
                        order_id: order.id,
                        amount: body.amount,
                        status: 'succeeded',
                        metadata: body.metadata ?? {},
                        created_at: new Date().toISOString(),
                    });
                    order.refunded_amount = (order.refunded_amount ?? 0) + body.amount;
                };
                throw new Error('The request timed out.');
            }
            const refund = {
                id: `refund_${polar.refunds.length + 1}`,
                order_id: order.id,
                amount: body.amount,
                status: polar.refundStatus,
                metadata: polar.refundErrorsAfterStripe ? {} : (body.metadata ?? {}),
                created_at: new Date().toISOString(),
                comment: body.comment ?? null,
            };
            polar.refunds.push(refund);
            if (refund.status === 'succeeded')
                order.refunded_amount = (order.refunded_amount ?? 0) + refund.amount;
            if (polar.refundErrorsAfterStripe) {
                polar.refundErrorsAfterStripe = false;
                throw new PolarClientError(500, { error: 'InternalServerError' });
            }
            const after = polar.afterRefundCreate;
            polar.afterRefundCreate = null;
            await after?.();
            if (polar.refundAnswerLost) {
                polar.refundAnswerLost = false;
                throw new Error('The request timed out.');
            }
            return { ...refund, tax_amount: 18, currency: order.currency ?? 'usd' };
        },
    },
};

vi.mock('@polar-sh/sdk/2026-10', async (importOriginal) => {
    const real = await importOriginal<typeof PolarSdk>();
    // The timeout HushOS gives the call it is about to make (seconds), as the SDK takes it.
    return {
        ...real,
        createPolar: (options?: { timeout?: number }) => {
            polar.callTimeoutS = options?.timeout ?? null;
            return fakeClient;
        },
    };
});

/*
 * The repositories as they are, but as plain objects, so a test can make one call do something
 * first (a payer leaving at the moment a change takes the plan's claim). Nothing else differs.
 */
/* Whether the server keeps more versions of a file; off, as it is by default. */
const versions = { kept: false };
vi.mock('@hushos/env/versions', () => ({
    versionsEnv: {
        get DRIVE_KEEP_VERSIONS_ENABLED() {
            return versions.kept;
        },
    },
}));

vi.mock('@hushos/db', async (importOriginal) => {
    const real = await importOriginal<typeof HushosDb>();
    return { ...real, billingRepository: { ...real.billingRepository } };
});

/* The plan-ending mail a dissolved family's payer was sent, in order (its words are the template's). */
const planEndingMail: { to: string; endsOn: string; reason?: string }[] = [];
/* How many plan-ending mails fail (the provider down, no email settings) before one is sent. */
const mailer = { failures: 0 };
/* Verification links sign-up sends, as the email would carry them. */
const verificationMail: { to: string; url: string }[] = [];
/* Written in affiliate-own.test.ts; here only that they went. */
const affiliateMail: { to: string; discount?: unknown; inviteUrl?: string }[] = [];
vi.mock('@hushos/emails/affiliates', () => ({
    sendAffiliateChange: async (to: string) => void affiliateMail.push({ to }),
    sendAffiliateInvitation: async (
        to: string,
        { discount, inviteUrl }: { discount: unknown; inviteUrl: string },
    ) => void affiliateMail.push({ to, discount, inviteUrl }),
}));

vi.mock('@hushos/emails/server', () => ({
    sendVerificationEmail: async (to: string, url: string) => {
        verificationMail.push({ to, url });
    },
    sendFamilyPlanEnding: async (to: string, input: { endsOn: string; reason?: string }) => {
        if (mailer.failures > 0) {
            mailer.failures -= 1;
            throw new Error('Email is not configured.');
        }
        planEndingMail.push({
            to,
            endsOn: input.endsOn,
            // Said only when it isn't the dissolved family's mail, so those tests read as before.
            ...(input.reason && input.reason !== 'dissolved' ? { reason: input.reason } : {}),
        });
    },
}));

const {
    closeDatabase,
    createTestAccount,
    createTestFamily,
    deleteTestAccount,
    lockObserver,
    resetDatabase,
    setTestMember,
    setTestUsedBytes,
} = await import('../../db/test/helpers');
const { registered, signedIn } = await import('../../db/test/accounts');
const {
    billingRepository,
    authRepository,
    db,
    driveRepository,
    groupsRepository,
    growthRepository,
    orderRefundsRepository,
} = await import('@hushos/db');
/* Raw SQL on the test database, for fault injection only. */
const rawSql = (text: string) => db.$client.query(text);

const { log } = await import('@hushos/logging');
const billing = await import('./server');
const growth = await import('./growth');
/* `billing.end-personal-plan` jobs sent, in order; tests run them as the worker would. */
const endingJobs: EndPersonalPlanJob[] = [];
/* `billing.cancel-dissolved` jobs sent (their families), in order; run as the worker would. */
const cancelJobs: string[] = [];

function subscribe(userId: string, subscription: Partial<FakeSubscription> & { id: string }) {
    const full: FakeSubscription = {
        status: 'active',
        product_id: PRO,
        recurring_interval: 'month',
        amount: 1000,
        currency: 'usd',
        current_period_start: new Date(Date.now() - DAY).toISOString(),
        current_period_end: new Date(Date.now() + 30 * DAY).toISOString(),
        cancel_at_period_end: false,
        ended_at: null,
        ...subscription,
    };
    const customer = polar.customers.get(userId) ?? {
        id: `cus_${userId.slice(0, 8)}`,
        subscriptions: [],
    };
    customer.subscriptions = customer.subscriptions.filter((s) => s.id !== full.id).concat(full);
    polar.customers.set(userId, customer);
    polar.subscriptions.set(full.id, full);
    return full;
}

async function signedWebhook(body: object) {
    const payload = JSON.stringify(body);
    const id = `msg_${Math.random().toString(36).slice(2)}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const key = await crypto.subtle.importKey(
        'raw',
        SECRET_BYTES,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
    );
    const signature = Buffer.from(
        await crypto.subtle.sign(
            'HMAC',
            key,
            new TextEncoder().encode(`${id}.${timestamp}.${payload}`),
        ),
    ).toString('base64');
    return new Request('http://localhost/api/billing/webhook', {
        method: 'POST',
        headers: {
            'content-type': 'application/json',
            'webhook-id': id,
            'webhook-timestamp': timestamp,
            'webhook-signature': `v1,${signature}`,
        },
        body: payload,
    });
}

beforeEach(async () => {
    await resetDatabase();
    polar.customers.clear();
    polar.subscriptions.clear();
    polar.discounts = [];
    polar.discountsFail = false;
    polar.slowDiscountsMs = 0;
    polar.checkouts = [];
    polar.sessions = [];
    polar.raiseRefusal = null;
    polar.raiseLeavesOrder = false;
    polar.chargeSettlesInMs = null;
    polar.raiseOrderLagMs = null;
    polar.slowOrderReadsMs = 0;
    polar.slowChangeMs = 0;
    polar.changeAnswerLost = false;
    // Short waits for a charge to settle, so a charge the bank holds costs a test no seconds;
    // the tests of the waits themselves put the real ones back.
    billing.setSettleDelays([5, 10, 20]);
    polar.cutFailures = 0;
    polar.beforeCut = null;
    polar.beforeDiscountCreate = null;
    polar.beforeDiscountDelete = null;
    polar.beforeDiscountUpdate = null;
    polar.ignoresDiscountEnd = false;
    polar.ordersFail = false;
    polar.beforeProductChange = null;
    polar.ignoresMoves = false;
    polar.ordersLag = false;
    polar.checkoutOrders = [];
    polar.orders = [];
    polar.refunds = [];
    polar.refundFailures = 0;
    polar.refundAnswerLost = false;
    polar.refundRefusals = 0;
    polar.refundLandsLate = false;
    polar.lateRefund = null;
    polar.refundErrorsAfterStripe = false;
    polar.refundLatencyMs = 0;
    polar.afterRefundCreate = null;
    polar.refundWindowDays = null;
    polar.refusedOrders = new Map();
    polar.refundedAlreadyOrders = new Set();
    polar.onRefundList = null;
    polar.refundStatus = 'succeeded';
    polar.refundsUnreadable = false;
    polar.revokeAt = null;
    polar.revokeAnswerLost = false;
    polar.revokeTimesOut = false;
    polar.revokeRefusals = new Map();
    polar.revokeFailures = 0;
    polar.cancelFailures = 0;
    polar.beforeCancel = null;
    polar.cancelRefusal = null;
    polar.cancelAnswerLost = false;
    polar.unauthorized = false;
    polar.stateListsLapsed = false;
    polar.listFailure = null;
    polar.checkoutFailures = 0;
    polar.checkoutStatus = new Map();
    planEndingMail.length = 0;
    mailer.failures = 0;
    cancelJobs.length = 0;
    billing.setDissolveCancelQueue(async (groupId) => {
        cancelJobs.push(groupId);
    });
    endingJobs.length = 0;
    billing.setEndPersonalPlanQueue(async (job) => {
        endingJobs.push(job);
    });
    billing.setCutRetryQueue(undefined);
    polar.calls = [];
});
afterAll(closeDatabase);

describe('catalogue', () => {
    test('lists only recurring products with plan metadata, in quota order', async () => {
        const catalogue = await billing.listCatalogue();
        expect(catalogue.enabled).toBe(true);
        expect(catalogue.plans.map((plan) => plan.name)).toEqual(['Pro (monthly)', 'Max (yearly)']);
        expect(catalogue.plans[0]).toMatchObject({
            id: PRO,
            interval: 'month',
            amount: 1000,
            currency: 'usd',
            prices: { usd: 1000, inr: 79900 },
            quotaBytes: (500n * GIB).toString(),
            recommended: true,
        });
        expect(catalogue.plans[1]?.recommended).toBe(false);
    });

    test('lists the valid family plans with families on, smallest pool first', async () => {
        const catalogue = await billing.listCatalogue();
        // The mismatched, off-bound, low-minimum, fractional, per-member and unknown-tier
        // products are dropped, and with the tiers on sale the single plan is not offered.
        expect(catalogue.families.map((family) => family.id)).toEqual([
            PLUS,
            PRO_FAMILY,
            PRO_YEARLY,
            MAX_FAMILY,
        ]);
        expect(catalogue.families[0]).not.toHaveProperty('archived');
    });

    test('a family product with a tier key HushOS does not know is dropped', async () => {
        const { readFamilyProduct } = await import('./provider');
        const mega = polar.products.find((candidate) => candidate.name === 'Family Mega (monthly)');
        expect(mega?.metadata).toMatchObject({ hushos_tier: 'mega' });
        expect(readFamilyProduct(mega as never)).toBeNull();
        // The same product with a known key reads.
        expect(
            readFamilyProduct({
                ...mega,
                metadata: { ...mega!.metadata, hushos_tier: 'max' },
            } as never),
        ).toMatchObject({ tier: 'max' });
        expect((await billing.listCatalogue()).families.map((family) => family.name)).not.toContain(
            'Family Mega (monthly)',
        );
    });

    test('two products for one tier and period: the newest is offered, whatever the order', async () => {
        const { offeredFamilies, readFamilyProduct } = await import('./provider');
        const read = (id: string, createdAt: string, newId = id) => ({
            ...readFamilyProduct(polar.products.find((candidate) => candidate.id === id) as never)!,
            id: newId,
            createdAt,
        });
        const older = read(PLUS, '2026-10-01T00:00:00Z');
        const newer = read(PLUS, '2026-10-18T00:00:00Z', 'plus-again');
        const max = read(MAX_FAMILY, '2026-10-01T00:00:00Z');
        expect(offeredFamilies([older, newer, max])).toEqual([newer, max]);
        expect(offeredFamilies([newer, older, max])).toEqual([newer, max]);
        // The same moment: the larger id, so every server picks the same one.
        const twin = { ...older, id: 'zzz' };
        expect(offeredFamilies([twin, older])).toEqual([twin]);
        expect(offeredFamilies([older, twin])).toEqual([twin]);
        // An archived newer one leaves the older on sale.
        expect(offeredFamilies([older, { ...newer, archived: true }])).toEqual([older]);
    });

    test('the single plan is hidden only in a billing period a tier is offered in', async () => {
        const { offeredFamilies, readFamilyProduct } = await import('./provider');
        const single = readFamilyProduct(
            polar.products.find((candidate) => candidate.id === FAMILY) as never,
        )!;
        const singleYearly = { ...single, id: 'family-yearly', interval: 'year' as const };
        const read = (id: string) =>
            readFamilyProduct(polar.products.find((candidate) => candidate.id === id) as never)!;
        // Monthly tiers only: the yearly single plan stays on sale; the monthly one goes.
        expect(offeredFamilies([single, singleYearly, read(PLUS), read(MAX_FAMILY)])).toEqual([
            singleYearly,
            read(PLUS),
            read(MAX_FAMILY),
        ]);
        expect(offeredFamilies([single, singleYearly, read(PRO_YEARLY)])).toEqual([
            single,
            read(PRO_YEARLY),
        ]);
    });

    test('the single plan is offered only while no tier is, and never once archived', async () => {
        const { offeredFamilies, readFamilyProduct } = await import('./provider');
        const read = (id: string) =>
            readFamilyProduct(polar.products.find((candidate) => candidate.id === id) as never)!;
        const single = read(FAMILY);
        expect(single).toMatchObject({ tier: null, includedMembers: 6 });
        expect(offeredFamilies([single])).toEqual([single]);
        expect(offeredFamilies([single, read(PLUS), read(MAX_FAMILY)])).toEqual([
            read(PLUS),
            read(MAX_FAMILY),
        ]);
        expect(offeredFamilies([{ ...single, archived: true }])).toEqual([]);
        // An archived tier still counts as none on sale.
        expect(offeredFamilies([single, { ...read(PLUS), archived: true }])).toEqual([single]);
    });

    test('reads the three tiers with four included and the same price a member on each', async () => {
        const families = (await billing.listCatalogue()).families.filter(
            (family) => family.tier !== null,
        );
        expect(
            families.map(({ name, tier, interval, quotaBytes, recommended }) => ({
                name,
                tier,
                interval,
                quotaBytes,
                recommended,
            })),
        ).toEqual([
            {
                name: 'Family Plus (monthly)',
                tier: 'plus',
                interval: 'month',
                quotaBytes: PLUS_POOL.toString(),
                recommended: false,
            },
            {
                name: 'Family Pro (monthly)',
                tier: 'pro',
                interval: 'month',
                quotaBytes: FAMILY_POOL.toString(),
                recommended: true,
            },
            {
                name: 'Family Pro (yearly)',
                tier: 'pro',
                interval: 'year',
                quotaBytes: FAMILY_POOL.toString(),
                recommended: true,
            },
            {
                name: 'Family Max (monthly)',
                tier: 'max',
                interval: 'month',
                quotaBytes: MAX_POOL.toString(),
                recommended: false,
            },
        ]);
        for (const family of families) {
            expect(family.includedMembers).toBe(4);
            expect(family.maxMembers).toBe(20);
        }
        // Unit amounts arrive as strings and are read as whole minor units, per currency.
        expect(families[0]?.prices).toEqual({
            usd: { base: 1000, perMember: 150 },
            eur: { base: 1000, perMember: 150 },
            gbp: { base: 800, perMember: 120 },
            inr: { base: 39900, perMember: 5900 },
        });
        expect(families[2]?.prices.usd).toEqual({ base: 19200, perMember: 1500 });
        // A tier is never offered as a person's plan.
        expect((await billing.listCatalogue()).plans.map((plan) => plan.name)).toEqual([
            'Pro (monthly)',
            'Max (yearly)',
        ]);
    });
});

describe('reconcileCustomer', () => {
    test('grants the allowance for an active subscription and records the customer', async () => {
        const { userId } = await createTestAccount();
        subscribe(userId, { id: 'sub_a' });
        await billing.reconcileCustomer(userId);
        const allowance = await authRepository.getStorageAllowance(userId);
        expect(allowance?.quotaBytes).toBe((501n * GIB).toString());
        const summary = await billing.getSummary({
            id: userId,
            name: 'Test',
            email: 'x@hushos.test',
        });
        expect(summary.subscription?.productName).toBe('Pro (monthly)');
        expect(summary.subscription?.amount).toBe(1000);
        expect(summary.subscription?.currency).toBe('usd');
        expect(summary.hasCustomer).toBe(true);
    });

    test('keeps a past-due subscription by reading it directly', async () => {
        const { userId } = await createTestAccount();
        const sub = subscribe(userId, { id: 'sub_b' });
        await billing.reconcileCustomer(userId);
        sub.status = 'past_due';
        await billing.reconcileCustomer(userId);
        expect(polar.calls).toContain('subscriptions.get:sub_b');
        expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(
            (501n * GIB).toString(),
        );
        expect((await billingRepository.getBillingSummary(userId)).subscription?.status).toBe(
            'past_due',
        );
    });

    test('a past-due plan whose period and grace days are over: its delivery is taken, and its payment’s gives the space back', async () => {
        const { userId } = await createTestAccount();
        const sub = subscribe(userId, { id: 'sub_late' });
        await billing.reconcileCustomer(userId);
        const deliver = async () =>
            billing.handleWebhook(
                await signedWebhook({
                    type: 'subscription.updated',
                    data: { id: sub.id, customer: { external_id: userId } },
                }),
            );
        sub.status = 'past_due';
        sub.current_period_end = new Date(Date.now() - 4 * DAY).toISOString();
        expect((await deliver()).status).toBe(200);
        expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(GIB.toString());
        // Still the current plan, with the payment overdue.
        expect((await billingRepository.getBillingSummary(userId)).subscription).toMatchObject({
            id: sub.id,
            status: 'past_due',
            endedAt: null,
        });
        sub.status = 'active';
        sub.current_period_end = new Date(Date.now() + 26 * DAY).toISOString();
        expect((await deliver()).status).toBe(200);
        expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(
            (501n * GIB).toString(),
        );
    });

    test.each([
        ['made first', ['sub_over', 'sub_paid']],
        ['made last', ['sub_paid', 'sub_over']],
    ])(
        'a cancel ends the plan that gives storage, not one beside it whose period and grace days are over (%s)',
        async (_, ids) => {
            const { userId } = await createTestAccount();
            for (const id of ids)
                subscribe(userId, {
                    id,
                    ...(id === 'sub_over' && {
                        current_period_end: new Date(Date.now() - 4 * DAY).toISOString(),
                    }),
                });
            await billing.reconcileCustomer(userId);
            await billing.cancelAtPeriodEnd(
                { id: userId, name: 'Test', email: 'x@hushos.test' },
                {},
            );
            expect(polar.subscriptions.get('sub_paid')?.cancel_at_period_end).toBe(true);
            expect(polar.subscriptions.get('sub_over')?.cancel_at_period_end).toBe(false);
        },
    );

    test('a plan whose period and grace days are over is switched by a checkout, never joined by a second', async () => {
        const { userId } = await createTestAccount();
        const sub = subscribe(userId, {
            id: 'sub_over',
            current_period_end: new Date(Date.now() - 4 * DAY).toISOString(),
        });
        await billing.reconcileCustomer(userId);
        const checkouts = polar.checkouts.length;
        await billing.startCheckout({ id: userId, name: 'Test', email: 'x@hushos.test' }, MAX);
        expect(sub.product_id).toBe(MAX);
        expect(polar.checkouts).toHaveLength(checkouts);
    });

    test('revokes the allowance when the subscription has ended', async () => {
        const { userId } = await createTestAccount();
        const sub = subscribe(userId, { id: 'sub_c' });
        await billing.reconcileCustomer(userId);
        sub.status = 'canceled';
        sub.ended_at = new Date().toISOString();
        await billing.reconcileCustomer(userId);
        expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(GIB.toString());
    });

    test('ignores a subscription whose product is not a HushOS plan', async () => {
        const { userId } = await createTestAccount();
        subscribe(userId, { id: 'sub_d', product_id: '33333333-aaaa-4aaa-8aaa-333333333333' });
        await billing.reconcileCustomer(userId);
        expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(GIB.toString());
    });

    test('a customer unknown to Polar leaves nothing behind', async () => {
        const { userId } = await createTestAccount();
        await billing.reconcileCustomer(userId);
        expect(await billingRepository.getCustomer(userId)).toBeNull();
    });

    test('a person’s sync is rate-limited per person, and a refused one asks Polar nothing', async () => {
        const [first, second] = await Promise.all([createTestAccount(), createTestAccount()]);
        const user = (userId: string) => ({ id: userId, name: 'Test', email: 'x@hushos.test' });
        subscribe(first.userId, { id: 'sub_e' });
        for (let index = 0; index < 10; index++) await billing.sync(user(first.userId));
        polar.calls = [];
        await expect(billing.sync(user(first.userId))).rejects.toMatchObject({ status: 429 });
        expect(polar.calls).toEqual([]);
        // Someone else's budget is their own.
        await expect(billing.sync(user(second.userId))).resolves.toMatchObject({
            subscription: null,
        });
    });
});

describe('handleWebhook', () => {
    test('a signed delivery is applied once and a replay is acknowledged without work', async () => {
        const { userId } = await createTestAccount();
        subscribe(userId, { id: 'sub_e' });
        const request = await signedWebhook({
            type: 'customer.state_changed',
            data: { id: 'cus_x', external_id: userId, email: 'x@hushos.test' },
        });
        const first = await billing.handleWebhook(request.clone());
        expect(first.status).toBe(200);
        expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(
            (501n * GIB).toString(),
        );
        const reads = polar.calls.filter((call) =>
            call.startsWith('customers.getStateExternal'),
        ).length;
        const second = await billing.handleWebhook(request);
        expect(second.status).toBe(200);
        expect(
            polar.calls.filter((call) => call.startsWith('customers.getStateExternal')),
        ).toHaveLength(reads);
    });

    test('a bad signature is refused before anything is read', async () => {
        const request = await signedWebhook({
            type: 'customer.state_changed',
            data: { external_id: 'x' },
        });
        const tampered = new Request(request.url, {
            method: 'POST',
            headers: request.headers,
            body: '{"type":"customer.state_changed","data":{"external_id":"y"}}',
        });
        const response = await billing.handleWebhook(tampered);
        expect(response.status).toBe(403);
        expect(polar.calls).toEqual([]);
    });

    test('a body past the cap is refused without reading it whole, with no length to go by', async () => {
        // 100 chunks of 64 KiB (6.4 MB), sent chunked: no Content-Length for the cap to refuse.
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled += 1;
                if (pulled > 100) controller.close();
                else controller.enqueue(new Uint8Array(64 * 1024).fill(0x78));
            },
        });
        const response = await billing.handleWebhook(
            new Request('http://localhost/api/billing/webhook', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body,
                // @ts-expect-error Node and Bun need this for a streamed request body.
                duplex: 'half',
            }),
        );
        expect(response.status).toBe(413);
        // Stopped just past 256 KiB: 5 chunks, not the 100 it was offered.
        expect(pulled).toBeLessThan(10);
        expect(polar.calls).toEqual([]);
    });

    test('an unknown event type is acknowledged and ignored', async () => {
        const response = await billing.handleWebhook(
            await signedWebhook({ type: 'something.new', data: {} }),
        );
        expect(response.status).toBe(200);
        expect(polar.calls).toEqual([]);
    });
});

describe('coupon lookups', () => {
    const { count } = billing.DISCOUNT_LOOKUP_LIMIT;

    test('a person may ask Polar about so many unknown codes; then 429, and Polar isn’t asked', async () => {
        const visitor = await createTestAccount();
        for (let n = 0; n < count; n++)
            await expect(growth.rememberCoupon(visitor.userId, `GUESS${n}`)).rejects.toThrow(
                'That code is not valid.',
            );
        const asked = polar.calls.length;
        await expect(growth.rememberCoupon(visitor.userId, 'GUESS99')).rejects.toMatchObject({
            status: 429,
        });
        expect(polar.calls.length).toBe(asked);
        // Someone else's guesses are their own.
        const other = await createTestAccount();
        await expect(growth.rememberCoupon(other.userId, 'GUESS98')).rejects.toThrow(
            'That code is not valid.',
        );
    });

    test('a code already remembered costs nothing against the limit', async () => {
        polar.discounts.push({
            id: 'disc_spring',
            code: 'SPRING',
            duration: 'once',
            basis_points: 1000,
        });
        const visitor = await createTestAccount();
        for (let n = 0; n < count + 5; n++)
            expect(await growth.rememberCoupon(visitor.userId, 'spring')).toEqual({
                code: 'SPRING',
            });
        expect(polar.calls.filter((call) => call === 'discounts.list:SPRING')).toHaveLength(1);
    });

    test('the public offer page is limited by address: past it the page is missing, Polar unasked', async () => {
        for (let n = 0; n < count; n++)
            expect(await growth.getOfferLanding(`offer-guess${n}`, '203.0.113.9')).toBeNull();
        const asked = polar.calls.length;
        expect(await growth.getOfferLanding('offer-guess-next', '203.0.113.9')).toBeNull();
        expect(polar.calls.length).toBe(asked);
        // Another address still reaches Polar. (Codes no earlier test cached: a cached code costs nothing.)
        await growth.getOfferLanding('offer-guess-other', '198.51.100.4');
        expect(polar.calls.length).toBe(asked + 1);
    });

    test('the codes looked up are remembered up to a bound, oldest first out', async () => {
        const total = billing.DISCOUNT_CACHE_ENTRIES + 50;
        for (let n = 0; n < total; n++) await billing.findProviderDiscount(`CODE${n}`);
        expect(billing.discountCacheSize()).toBe(billing.DISCOUNT_CACHE_ENTRIES);
        // The newest is still remembered (no second call); the oldest was let go (asked again).
        const asked = polar.calls.length;
        await billing.findProviderDiscount(`CODE${total - 1}`);
        expect(polar.calls.length).toBe(asked);
        await billing.findProviderDiscount('CODE0');
        expect(polar.calls.length).toBe(asked + 1);
    });
});

describe('revokeForDeletion', () => {
    test('revokes active subscriptions and deletes the customer', async () => {
        const { userId } = await createTestAccount();
        subscribe(userId, { id: 'sub_f' });
        await billing.reconcileCustomer(userId);
        expect(await billing.revokeForDeletion(userId)).toBe(true);
        expect(polar.calls).toContain('subscriptions.revoke:sub_f');
        expect(polar.calls).toContain(`customers.deleteExternal:${userId}`);
    });

    test('revokes a past-due plan listed after a full page of ended ones', async () => {
        const { userId } = await createTestAccount();
        subscribe(userId, { id: 'sub_live' });
        await billing.reconcileCustomer(userId);
        const customer = polar.customers.get(userId)!;
        const ended = Array.from({ length: 100 }, (_, i) => ({
            ...customer.subscriptions[0]!,
            id: `sub_old_${i}`,
            status: 'canceled',
            ended_at: new Date(Date.now() - DAY).toISOString(),
        }));
        // Past due: not in the customer's state, and not in the mirror (reconciled while active,
        // it went past due without a delivery reaching HushOS). Only Polar's list has it, last.
        const live = customer.subscriptions[0]!;
        live.status = 'past_due';
        customer.subscriptions = [...ended, live];
        await rawSql(`update billing_subscriptions set ended_at = now() where id = 'sub_live'`);
        await billing.revokeForDeletion(userId);
        expect(polar.calls).toContain('subscriptions.revoke:sub_live');
    });

    test('does nothing for an account that never bought anything', async () => {
        const { userId } = await createTestAccount();
        expect(await billing.revokeForDeletion(userId)).toBe(false);
        expect(polar.calls).toEqual([]);
    });
});

describe('a personal plan whose payment failed, or that is paused', () => {
    const userOfId = (userId: string) => ({ id: userId, name: 'Test', email: 'x@hushos.test' });
    const mirrored = async (userId: string) =>
        (await billingRepository.getBillingSummary(userId)).subscription;

    /* Someone on Pro whose plan Polar now answers as `status`, reconciled. */
    async function lapsedSubscriber(status: string, id = 'sub_lapsed') {
        const { userId } = await createTestAccount();
        const subscription = subscribe(userId, { id });
        await billing.reconcileCustomer(userId);
        subscription.status = status;
        await billing.reconcileCustomer(userId);
        polar.calls = [];
        return { userId, subscription };
    }

    test.each(['unpaid', 'incomplete', 'paused'])(
        'one Polar answers as %s is kept with its status and read again, gives Free’s storage, and is no current plan',
        async (status) => {
            const { userId, subscription } = await lapsedSubscriber(status);
            expect(await mirrored(userId)).toMatchObject({ status, endedAt: null });
            expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(
                GIB.toString(),
            );
            // The summary still names it, so the page can say why; it is not the live plan.
            const summary = await billing.getSummary(userOfId(userId));
            expect(summary.subscription).toMatchObject({ id: 'sub_lapsed', status });
            // A cancel or resume has nothing to act on, and asks Polar nothing.
            await expect(billing.cancelAtPeriodEnd(userOfId(userId), {})).rejects.toMatchObject({
                status: 404,
            });
            await expect(billing.resume(userOfId(userId))).rejects.toMatchObject({ status: 404 });
            expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual(
                [],
            );
            // The next reconcile reads it from Polar again.
            await billing.reconcileCustomer(userId);
            expect(polar.calls).toContain('subscriptions.get:sub_lapsed');
            expect(await mirrored(userId)).toMatchObject({ status, endedAt: null });
            // Paid, or resumed: live again.
            subscription.status = 'active';
            await billing.reconcileCustomer(userId);
            expect((await authRepository.getStorageAllowance(userId))?.quotaBytes).toBe(
                (501n * GIB).toString(),
            );
        },
    );

    test('an unpaid plan Polar no longer has (404) is recorded as ended', async () => {
        const { userId } = await lapsedSubscriber('unpaid');
        polar.subscriptions.delete('sub_lapsed');
        polar.customers.get(userId)!.subscriptions = [];
        await billing.reconcileCustomer(userId);
        expect(await mirrored(userId)).toMatchObject({
            status: 'unpaid',
            endedAt: expect.any(String),
        });
        expect(await billingRepository.listUnendedSubscriptionIds(userId)).toEqual([]);
    });

    test.each(['unpaid', 'incomplete', 'paused'])(
        'a checkout with a %s plan revokes it at Polar first, then opens a new checkout',
        async (status) => {
            const { userId, subscription } = await lapsedSubscriber(status);
            const result = await billing.startCheckout(userOfId(userId), MAX);
            expect(result).toEqual({ url: 'https://polar.test/checkout' });
            // Revoked before the checkout was made, never switched in place.
            const revoked = polar.calls.indexOf('subscriptions.revoke:sub_lapsed');
            expect(revoked).toBeGreaterThanOrEqual(0);
            expect(revoked).toBeLessThan(polar.calls.indexOf('checkouts.create'));
            expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual(
                [],
            );
            expect(subscription.ended_at).toBeTruthy();
            expect(await billingRepository.listUnendedSubscriptionIds(userId)).toEqual([]);
            // Recorded, so a payment Polar takes for it afterwards is refunded.
            expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
                userId,
                groupId: null,
                outcome: 'settled',
            });
        },
    );

    test('a second click, or a plan gone at Polar, is nothing to revoke and the checkout opens', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        // Another tab's checkout revoked it between this one's second read and its revoke: 403.
        polar.afterGet = () => {
            polar.afterGet = () => {
                subscription.status = 'canceled';
                subscription.ended_at = new Date().toISOString();
            };
        };
        await expect(billing.startCheckout(userOfId(userId), MAX)).resolves.toEqual({
            url: 'https://polar.test/checkout',
        });
        expect(polar.calls).toContain('subscriptions.revoke:sub_lapsed');
        // Gone at Polar between the read and the revoke: 404.
        const other = await lapsedSubscriber('paused', 'sub_gone');
        polar.afterGet = () => {
            polar.afterGet = () => {
                polar.subscriptions.delete('sub_gone');
            };
        };
        await expect(billing.startCheckout(userOfId(other.userId), MAX)).resolves.toEqual({
            url: 'https://polar.test/checkout',
        });
        expect(polar.calls).toContain('subscriptions.revoke:sub_gone');
    });

    test('a payment Polar takes after the checkout revoked it is refunded whole; an order paid before is left alone', async () => {
        const { userId, subscription } = await lapsedSubscriber('paused');
        subscription.current_period_start = new Date(Date.now() - 2 * DAY).toISOString();
        // The paused plan's last period, paid and used before the pause took effect.
        addPaidOrder(subscription, 'order_used', subscription.current_period_start);
        await billing.startCheckout(userOfId(userId), MAX);
        // A late delivery of that order's order.paid: not refunded, nothing queued.
        await deliverPaid(userId, subscription, 'order_used');
        expect(endingJobs).toEqual([]);
        // An order Polar takes after the revoke (made when the period began, paid now in the
        // portal): refunded whole, not for what was left of the period.
        addPaidOrder(subscription, 'order_late', subscription.current_period_start);
        await deliverPaid(userId, subscription, 'order_late');
        expect(endingJobs).toEqual([expect.objectContaining({ userId, groupId: null })]);
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_late', 999]]);
        expect(polar.refunds[0]).toMatchObject({
            comment: 'Paid after HushOS ended this plan, which no longer runs',
            metadata: { hushos_refund: expect.stringContaining(':order_late') },
        });
        expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
            outcome: 'settled',
        });
        // Run again (a retry, the daily reconcile), and the delivery again: nothing twice.
        await deliverPaid(userId, subscription, 'order_late');
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_late', 999]]);
    });

    test('a second payment noted while the job is refunding the first is refunded too', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        await billing.startCheckout(userOfId(userId), MAX);
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(userId, subscription, 'order_late');
        const [job] = endingJobs;
        // The second order.paid lands after the run read the orders, before it closes.
        polar.onRefundList = async () => {
            addPaidOrder(subscription, 'order_later');
            await deliverPaid(userId, subscription, 'order_later');
        };
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(billing.endPersonalPlans(job!)).rejects.toThrow();
            expect(refundsMade()).toEqual([['order_late', 999]]);
            expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBeNull();
            // pg-boss's retry of the same job.
            await billing.endPersonalPlans(job!);
        } finally {
            warn.mockRestore();
        }
        expect(refundsMade()).toEqual([
            ['order_late', 999],
            ['order_later', 999],
        ]);
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBe('settled');
    });

    test('a revoke whose answer is lost still has a later payment refunded', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        // The revoke lands at Polar; its answer doesn't arrive, so the checkout is refused.
        polar.revokeAnswerLost = true;
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 503,
        });
        expect(subscription.ended_at).toBeTruthy();
        expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
            groupId: null,
            revokedAt: null,
            outcome: 'settled',
        });
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(userId, subscription, 'order_late');
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_late', 999]]);
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.revokedAt).toBeInstanceOf(
            Date,
        );
    });

    test('such a payment partly made from the customer’s balance is refunded on that order only; the rest goes to operators', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        // An earlier card payment of theirs, which the pooled-member refund would draw on.
        polar.orders.push({
            id: 'order_earlier',
            subscription_id: subscription.id,
            status: 'paid',
            due_amount: 0,
            created_at: new Date(Date.now() - 40 * DAY).toISOString(),
            product_id: PRO,
            currency: 'usd',
            billing_reason: 'subscription_create',
            net_amount: 999,
            tax_amount: 180,
        });
        await billing.startCheckout(userOfId(userId), MAX);
        polar.orders.push({
            id: 'order_late',
            subscription_id: subscription.id,
            status: 'paid',
            due_amount: 0,
            created_at: subscription.current_period_start!,
            product_id: PRO,
            currency: 'usd',
            billing_reason: 'subscription_cycle',
            net_amount: 999,
            tax_amount: 180,
            applied_balance_amount: -300,
        });
        expect(
            (
                await billing.handleWebhook(
                    await signedWebhook({
                        type: 'order.paid',
                        data: {
                            id: 'order_late',
                            subscription_id: subscription.id,
                            created_at: subscription.current_period_start,
                            currency: 'usd',
                            customer: { external_id: userId },
                        },
                    }),
                )
            ).status,
        ).toBe(200);
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await runQueued(0);
        } finally {
            warn.mockRestore();
        }
        expect(refundsMade()).toEqual([['order_late', 699]]);
        expect(await billingRepository.listUnrefundable()).toEqual([
            expect.objectContaining({ subscriptionId: 'sub_lapsed', amount: 300 }),
        ]);
    });

    test('such a payment made wholly from the customer’s balance settles with nothing refunded, listed for operators', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        await billing.startCheckout(userOfId(userId), MAX);
        addPaidOrder(subscription, 'order_late');
        polar.orders.at(-1)!.applied_balance_amount = -999;
        await deliverPaid(userId, subscription, 'order_late');
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await runQueued(0);
        } finally {
            warn.mockRestore();
        }
        expect(refundsMade()).toEqual([]);
        expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
            outcome: 'settled',
            unrefundableAmount: 999,
        });
    });

    test('a refund of such a payment that keeps failing is logged as an error and listed as owed', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        await billing.startCheckout(userOfId(userId), MAX);
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(userId, subscription, 'order_late');
        const [job] = endingJobs;
        polar.refundRefusals = 5;
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            for (let attempt = 1; attempt <= 4; attempt++) {
                await expect(billing.endPersonalPlans(job!)).rejects.toThrow();
                expect(await billingRepository.listRefundsOwed()).toEqual([]);
            }
            expect(await billing.endPersonalPlans(job!)).toMatchObject({ owed: 1 });
            expect(await billingRepository.listRefundsOwed()).toEqual([
                expect.objectContaining({
                    orderId: 'order_late',
                    userId,
                    amount: 999,
                    currency: 'usd',
                    failures: 5,
                }),
            ]);
            expect(error).toHaveBeenCalledWith(
                expect.objectContaining({ message: 'Refund owed: Polar has not refunded it' }),
            );
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
        expect(refundsMade()).toEqual([]);
    });

    test('a plan chosen at sign-up isn’t carried to checkout past a lapsed plan', async () => {
        const { userId } = await lapsedSubscriber('unpaid');
        await rawSql(
            `insert into account_intents (user_id, plan_product_id) values ('${userId}', '${MAX}')`,
        );
        expect((await billing.getSummary(userOfId(userId))).intendedPlan).toBeNull();
        // Without the lapsed plan it would be.
        await rawSql(
            `update billing_subscriptions set ended_at = now() where user_id = '${userId}'`,
        );
        expect((await billing.getSummary(userOfId(userId))).intendedPlan).toBe(MAX);
    });

    test.each(['past_due', 'unpaid', 'paused'])(
        'deleting the account revokes a %s plan before the Polar customer goes',
        async (status) => {
            const { userId } = await lapsedSubscriber(status);
            await billing.revokeForDeletion(userId);
            const revoked = polar.calls.indexOf('subscriptions.revoke:sub_lapsed');
            expect(revoked).toBeGreaterThanOrEqual(0);
            expect(revoked).toBeLessThan(polar.calls.indexOf(`customers.deleteExternal:${userId}`));
        },
    );

    test('deleting the account goes on when a plan the mirror holds was already revoked', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.revokeForDeletion(userId);
        expect(polar.calls).toContain(`customers.deleteExternal:${userId}`);
    });

    test('a lapsed plan Polar has made live again meanwhile is kept and switched in place', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        // Paid in the portal just now; no delivery has arrived yet.
        subscription.status = 'active';
        const result = await billing.startCheckout(userOfId(userId), MAX);
        expect(result).toEqual({ url: null });
        expect(polar.calls).not.toContain('subscriptions.revoke:sub_lapsed');
        expect(polar.calls).not.toContain('checkouts.create');
        expect(subscription.product_id).toBe(MAX);
    });

    test('a revoke that times out without landing: the payment that restores the plan is theirs, and nothing of it is refunded later', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        polar.revokeTimesOut = true;
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 503,
        });
        expect(subscription.ended_at).toBeNull();
        // They pay in the portal instead: the plan runs again.
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a', new Date(Date.now() - DAY).toISOString());
        await deliverPaid(userId, subscription, 'order_a');
        await runQueued(0);
        // Polar shows it running: never revoked, so the payment is theirs, unrefunded.
        expect(refundsMade()).toEqual([]);
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBe('dropped');
        expect((await billingRepository.getPlanRefund('order_a'))?.status).toBe('none');
        // Months later it lapses again, and another checkout revokes it; then a dunning email is
        // answered: that order alone is refunded, never the month they used.
        // Its next renewal fails: a new period, unpaid.
        subscription.status = 'unpaid';
        subscription.current_period_start = new Date().toISOString();
        await billing.reconcileCustomer(userId);
        await billing.startCheckout(userOfId(userId), MAX);
        expect(subscription.ended_at).toBeTruthy();
        addPaidOrder(subscription, 'order_b');
        const before = endingJobs.length;
        await deliverPaid(userId, subscription, 'order_b');
        await runQueued(before);
        expect(refundsMade()).toEqual([['order_b', 999]]);
    });

    test('after a dropped revoke, the plan renews and its owner joins a family: its ending settles', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        polar.revokeTimesOut = true;
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 503,
        });
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a', new Date(Date.now() - 3 * DAY).toISOString());
        await deliverPaid(userId, subscription, 'order_a');
        await runQueued(0);
        // It renews: order_a now lies before the plan's period.
        subscription.current_period_start = new Date(Date.now() - DAY).toISOString();
        await billing.reconcileCustomer(userId);
        const { groupId } = await familyOnPlan();
        await setTestMember({ groupId, userId, state: 'active' });
        endingJobs.length = 0;
        expect(await billing.queuePlanEnding(userId)).toBe(true);
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await runQueued(0);
        } finally {
            warn.mockRestore();
        }
        expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
            groupId,
            outcome: 'settled',
        });
        // Revoked for the family; order_a paid the period before, used: nothing refunded.
        expect(callsTo('subscriptions.revoke')).toContain('subscriptions.revoke:sub_lapsed');
        expect(refundsMade()).toEqual([]);
        expect((await billingRepository.getPlanRefund('order_a'))?.status).toBe('none');
    });

    test('a revoke that lands but answers 502 keeps the ending: a payment just before it is refunded', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        const original = fakeClient.subscriptions.revoke.bind(fakeClient.subscriptions);
        const spy = vi
            .spyOn(fakeClient.subscriptions, 'revoke')
            .mockImplementation(async (id: string) => {
                // A payment lands between HushOS's second read and the revoke.
                addPaidOrder(subscription, 'order_y');
                await original(id);
                throw new PolarClientError(502, { error: 'BadGateway' });
            });
        try {
            await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toBeTruthy();
        } finally {
            spy.mockRestore();
        }
        expect(subscription.ended_at).toBeTruthy();
        expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
            groupId: null,
            outcome: 'settled',
        });
        const before = endingJobs.length;
        await deliverPaid(userId, subscription, 'order_y');
        await runQueued(before);
        expect(refundsMade()).toEqual([['order_y', 999]]);
    });

    test('a noted payment on a plan Polar no longer has is refunded, as for a family ending', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        polar.revokeTimesOut = true;
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 503,
        });
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(userId, subscription, 'order_late');
        polar.subscriptions.delete('sub_lapsed');
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_late', 999]]);
    });

    test('a checkout while the plan-ending job holds the lapsed ending is refused, and revokes nothing', async () => {
        const { userId } = await lapsedSubscriber('unpaid');
        polar.revokeTimesOut = true;
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 503,
        });
        expect(await billingRepository.takePlanEndingLease('sub_lapsed', 'a-job', 60_000)).toBe(
            true,
        );
        polar.calls = [];
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 409,
            message: 'Your old Pro plan is still ending. Try again in a few minutes.',
        });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(polar.calls).not.toContain('checkouts.create');
    });

    test('an unpaid plan with its period’s order paid is never revoked: the checkout waits', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        // Paid just before Polar's status caught up.
        addPaidOrder(subscription, 'order_paid', subscription.current_period_start);
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
                status: 409,
                message:
                    'A payment for your Pro plan is still going through, so it can’t be ended yet. Try again later, or contact support.',
            });
        } finally {
            warn.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(polar.calls).not.toContain('checkouts.create');
        expect(subscription.ended_at).toBeNull();
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBe('dropped');
    });

    test('an unpaid plan whose period’s order was refunded whole is revoked as usual', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        addPaidOrder(subscription, 'order_refunded', subscription.current_period_start);
        polar.orders.at(-1)!.refunded_amount = 999;
        expect(await billing.startCheckout(userOfId(userId), MAX)).toEqual({
            url: 'https://polar.test/checkout',
        });
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_lapsed']);
    });

    test('the job closes an ending only while it holds it', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        await billing.startCheckout(userOfId(userId), MAX);
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(userId, subscription, 'order_late');
        // Its lease runs out mid-run, and another run takes the ending.
        polar.afterRefundCreate = async () => {
            await rawSql(
                "update personal_plan_endings set lease_owner = 'another-run', lease_until = now() + interval '1 hour' where subscription_id = 'sub_lapsed'",
            );
        };
        await expect(billing.endPersonalPlans(endingJobs[0]!)).rejects.toThrow(
            'Another run took this plan’s ending over; this one stops.',
        );
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBeNull();
    });

    test('a payment whose first delivery could not queue the job is refunded on its redelivery', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        await billing.startCheckout(userOfId(userId), MAX);
        addPaidOrder(subscription, 'order_late');
        billing.setEndPersonalPlanQueue(async () => {
            throw new Error('The queue is down.');
        });
        await deliverPaid(userId, subscription, 'order_late');
        billing.setEndPersonalPlanQueue(async (job) => {
            endingJobs.push(job);
        });
        expect(endingJobs).toEqual([]);
        // Polar delivers it again (a new delivery id): the job is queued this time.
        await deliverPaid(userId, subscription, 'order_late');
        expect(endingJobs).toHaveLength(1);
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_late', 999]]);
    });

    test('a payment between reading the plan and listing its paid orders keeps the plan, switched in place', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        // Paid in the portal just after the checkout read it.
        polar.afterGet = () => {
            subscription.status = 'active';
            addPaidOrder(subscription, 'order_paid');
        };
        expect(await billing.startCheckout(userOfId(userId), MAX)).toEqual({ url: null });
        expect(polar.calls).not.toContain('subscriptions.revoke:sub_lapsed');
        expect(polar.calls).not.toContain('checkouts.create');
        expect(subscription.product_id).toBe(MAX);
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBe('dropped');
    });

    test('Polar answering already ended for a plan still running refuses the checkout', async () => {
        const { userId } = await lapsedSubscriber('unpaid');
        polar.revokeRefusals.set('sub_lapsed', {
            status: 403,
            error: 'AlreadyCanceledSubscription',
        });
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 409,
        });
        expect(polar.calls).not.toContain('checkouts.create');
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBe('dropped');
    });

    test('a plan Polar has locked refuses the checkout with words, and tells operators', async () => {
        const { userId } = await lapsedSubscriber('unpaid');
        polar.revokeRefusals.set('sub_lapsed', { status: 409, error: 'SubscriptionLocked' });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
                status: 409,
                message:
                    'Your Pro plan is still changing, so it can’t be ended yet. Try again later, or contact support.',
            });
            expect(error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'A lapsed personal plan could not be revoked: Polar says it is locked',
                }),
            );
        } finally {
            error.mockRestore();
        }
        expect(polar.calls).not.toContain('checkouts.create');
    });

    test('a revoke Polar refuses stops the checkout and leaves the plan theirs', async () => {
        const { userId } = await lapsedSubscriber('unpaid');
        polar.revokeRefusals.set('sub_lapsed', { status: 422, error: 'HTTPValidationError' });
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 400,
        });
        expect(polar.calls).not.toContain('checkouts.create');
        expect(await mirrored(userId)).toMatchObject({ status: 'unpaid', endedAt: null });
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBe('dropped');
    });

    test('a revoke answered 503 that never landed: the payment that then restores the plan is theirs', async () => {
        const { userId, subscription } = await lapsedSubscriber('unpaid');
        polar.revokeFailures = 1;
        await expect(billing.startCheckout(userOfId(userId), MAX)).rejects.toMatchObject({
            status: 503,
        });
        expect(polar.calls).not.toContain('checkouts.create');
        // A 5xx may have landed: the ending stays until Polar's answer is read.
        expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
            outcome: 'settled',
            revokedAt: null,
        });
        // It hadn't: they pay in the portal, the plan runs again, and the payment is theirs.
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(userId, subscription, 'order_late');
        await runQueued(0);
        expect(refundsMade()).toEqual([]);
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.outcome).toBe('dropped');
        expect(await mirrored(userId)).toMatchObject({ status: 'active', endedAt: null });
    });

    test('deleting the account revokes a past-due plan HushOS never recorded', async () => {
        const { userId } = await lapsedSubscriber('unpaid');
        // A plan that went past due before any delivery reached HushOS.
        subscribe(userId, { id: 'sub_unrecorded', status: 'past_due' });
        await billing.revokeForDeletion(userId);
        const revoked = polar.calls.indexOf('subscriptions.revoke:sub_unrecorded');
        expect(revoked).toBeGreaterThanOrEqual(0);
        expect(revoked).toBeLessThan(polar.calls.indexOf(`customers.deleteExternal:${userId}`));
    });
});

describe('a family tier chosen at sign-up', () => {
    const userOfId = (userId: string) => ({ id: userId, name: 'Test', email: 'x@hushos.test' });
    const intend = (
        userId: string,
        plan: string,
        referral: string | null = null,
        currency: string | null = null,
    ) =>
        rawSql(
            `insert into account_intents (user_id, plan_product_id, referral_code, source, currency) values ('${userId}', '${plan}', ${referral ? `'${referral}'` : 'null'}, 'pricing', ${currency ? `'${currency}'` : 'null'})`,
        );

    test('is named until the app has opened it, and forgetting it keeps the code that came with it', async () => {
        const { userId } = await createTestAccount();
        await intend(userId, PRO_FAMILY, 'FRIEND25');
        const before = await billing.getSummary(userOfId(userId));
        expect(before).toMatchObject({
            intendedFamily: { plan: PRO_FAMILY, currency: null, people: null },
            intendedPlan: null,
        });
        await billing.forgetIntendedFamily(userOfId(userId));
        expect((await billing.getSummary(userOfId(userId))).intendedFamily).toBeNull();
        expect(await growthRepository.pendingReferralCode(userId)).toBe('FRIEND25');
    });

    test('a personal plan, or a product that isn’t a family plan, is never named as one', async () => {
        const personal = await createTestAccount();
        await intend(personal.userId, MAX);
        expect(await billing.getSummary(userOfId(personal.userId))).toMatchObject({
            intendedPlan: MAX,
            intendedFamily: null,
        });
        const stranger = await createTestAccount();
        await intend(stranger.userId, 'not-a-product');
        expect((await billing.getSummary(userOfId(stranger.userId))).intendedFamily).toBeNull();
    });

    /* The catalogue as `change` leaves it, past its cache; put back afterwards for later tests. */
    async function withCatalogue(change: () => () => void, run: () => Promise<void>) {
        const clock = vi.spyOn(Date, 'now');
        catalogueClock += 10 * 60_000;
        const undo = change();
        try {
            clock.mockReturnValue(new Date().getTime() + catalogueClock);
            await run();
        } finally {
            undo();
            clock.mockReturnValue(new Date().getTime() + catalogueClock + 5 * 60_000);
            await billing.listCatalogue();
            clock.mockRestore();
        }
    }

    test('a tier replaced since sign-up is named as the one on sale now, same tier and period', async () => {
        const { userId } = await createTestAccount();
        await intend(userId, PRO_FAMILY);
        const NEW_PRO = 'b6666666-aaaa-4aaa-8aaa-b66666666666';
        await withCatalogue(
            () => {
                polar.products.push({
                    ...tierProduct(NEW_PRO, 'Family Pro (monthly)', 'pro', FAMILY_POOL, {
                        usd: 2200,
                    }),
                    created_at: '2026-10-20T00:00:00Z',
                } as never);
                return () => polar.products.splice(polar.products.length - 1, 1);
            },
            async () => {
                expect((await billing.getSummary(userOfId(userId))).intendedFamily?.plan).toBe(
                    NEW_PRO,
                );
            },
        );
    });

    test('a tier no longer sold at all is still named, so the app sends them to Plans', async () => {
        const { userId } = await createTestAccount();
        await intend(userId, PRO_FAMILY);
        const pro = polar.products.find((candidate) => candidate.id === PRO_FAMILY)!;
        await withCatalogue(
            () => {
                pro.is_archived = true;
                return () => {
                    pro.is_archived = false;
                };
            },
            async () => {
                expect((await billing.getSummary(userOfId(userId))).intendedFamily?.plan).toBe(
                    PRO_FAMILY,
                );
            },
        );
        // The single Family plan from before the tiers, never offered beside them.
        const old = await createTestAccount();
        await intend(old.userId, FAMILY);
        expect((await billing.getSummary(userOfId(old.userId))).intendedFamily?.plan).toBe(FAMILY);
    });

    test('carries the currency the tier was shown in, only where the tier is priced in it', async () => {
        const rupees = await createTestAccount();
        await intend(rupees.userId, PRO_FAMILY, null, 'inr');
        expect((await billing.getSummary(userOfId(rupees.userId))).intendedFamily).toEqual({
            plan: PRO_FAMILY,
            currency: 'inr',
            people: null,
        });
        // Not sold in yen: the app picks one as it would without.
        const yen = await createTestAccount();
        await intend(yen.userId, PRO_FAMILY, null, 'jpy');
        expect((await billing.getSummary(userOfId(yen.userId))).intendedFamily).toEqual({
            plan: PRO_FAMILY,
            currency: null,
            people: null,
        });
    });

    test('forgetting it leaves a personal plan for its checkout', async () => {
        const { userId } = await createTestAccount();
        await intend(userId, MAX);
        await billing.forgetIntendedFamily(userOfId(userId));
        expect((await billing.getSummary(userOfId(userId))).intendedPlan).toBe(MAX);
    });
});

/*
 * Signing up for a family tier, driven through the real path as far as the fake Polar: the
 * registration email asked for with the tier, a code and the currency Pricing showed, the
 * link opened, the account registered (the repository's step; OPAQUE has no part in it),
 * the summary read as the first visit reads it, the tier forgotten (twice: a second landing
 * finds nothing), then the family's checkout in the currency signup carried.
 */
describe('signing up for a family tier, through to its checkout', () => {
    const sha = (value: string) => createHash('sha256').update(value).digest();
    const bytes = (length: number) => randomBytes(length);
    const registration = () => ({
        initialQuotaBytes: 1_073_741_824n,
        name: 'Sam Ortega',
        registrationRecord: 'record',
        profileVersion: 1,
        serverSetupId: 'primary',
        envelope: {
            envelopeVersion: 1,
            wrappingSalt: bytes(32),
            wrappingNonce: bytes(24),
            encryptedKey: bytes(48),
        },
        recovery: {
            wrappingSalt: bytes(32),
            wrappingNonce: bytes(24),
            encryptedKey: bytes(48),
            backupNonce: bytes(24),
            encryptedRecoveryKey: bytes(48),
            publicKey: bytes(32),
        },
        identity: {
            wrappingSalt: bytes(32),
            encryptionPublicKey: bytes(32),
            encryptionPrivateKeyNonce: bytes(24),
            encryptedEncryptionPrivateKey: bytes(48),
            signingPublicKey: bytes(32),
            signingSeedNonce: bytes(24),
            encryptedSigningSeed: bytes(48),
        },
        workspace: {
            id: randomUUID(),
            grant: {
                keyVersion: 1,
                wrappingSalt: bytes(32),
                wrappingNonce: bytes(24),
                encryptedKey: bytes(48),
            },
        },
    });

    /* Signs up as a person would, from the email with `intent`; the account as billing sees it. */
    async function signUp(intent: SignupIntent) {
        const auth = await import('@hushos/auth/server');
        const email = `family-${randomUUID()}@hushos.test`;
        await auth.requestRegistrationEmail(email, 'register', '203.0.113.7', intent);
        const link = new URL(verificationMail.filter((mail) => mail.to === email).at(-1)!.url);
        const { enrollmentToken } = await auth.verifyEmail(link.hash.slice('#verify='.length));
        const result = await authRepository.registerAccount({
            enrollmentTokenHash: sha(enrollmentToken),
            ...registration(),
        });
        if (result.status !== 'created') throw new Error(result.status);
        return { id: result.user.id, name: 'Sam Ortega', email };
    }

    test('the tier, the code and the currency reach the family’s checkout', async () => {
        const user = await signUp({
            plan: PRO_FAMILY,
            referral: 'FRIEND25',
            source: 'referral',
            currency: 'inr',
        });
        const summary = await billing.getSummary(user);
        expect(summary).toMatchObject({
            intendedPlan: null,
            intendedFamily: { plan: PRO_FAMILY, currency: 'inr' },
        });
        await billing.forgetIntendedFamily(user);
        await billing.forgetIntendedFamily(user);
        expect((await billing.getSummary(user)).intendedFamily).toBeNull();
        // Kept for the checkout that comes next.
        expect(await growthRepository.pendingReferralCode(user.id)).toBe('FRIEND25');
        const { groupId } = await createTestFamily({ organizerId: user.id, pooled: true });
        await billing.startGroupCheckout(user, groupId, {
            productId: summary.intendedFamily!.plan,
            currency: summary.intendedFamily!.currency!,
        });
        expect(polar.checkouts.at(-1)).toMatchObject({
            products: [PRO_FAMILY],
            currency: 'inr',
            units: 4,
            min_units: 4,
            max_units: 20,
            metadata: { hushos_group_id: groupId },
        });
    });

    /* Quoted for eight, never sold four: the count signup carried is the places the checkout buys. */
    test('the eight people a family tier was priced for are the places its checkout buys', async () => {
        const user = await signUp({ plan: PRO_FAMILY, source: 'pricing', people: 8 });
        const { plan, people } = (await billing.getSummary(user)).intendedFamily!;
        expect(people).toBe(8);
        const tier = (await billing.listCatalogue()).families.find(({ id }) => id === plan)!;
        const { groupId } = await createTestFamily({ organizerId: user.id, pooled: true });
        await billing.startGroupCheckout(user, groupId, {
            productId: plan,
            units: familyPlaces(tier, people)!,
        });
        expect(polar.checkouts.at(-1)).toMatchObject({
            products: [PRO_FAMILY],
            units: 8,
            metadata: { hushos_group_id: groupId },
        });
    });

    test('fewer people than the plan includes buy the places it includes', async () => {
        const user = await signUp({ plan: PRO_FAMILY, source: 'pricing', people: 2 });
        const { plan, people } = (await billing.getSummary(user)).intendedFamily!;
        const tier = (await billing.listCatalogue()).families.find(({ id }) => id === plan)!;
        expect(familyPlaces(tier, people)).toBe(4);
    });

    test('a count the plan can’t take, or no whole number, is dropped, and checkout refuses it', async () => {
        const crowd = await signUp({ plan: PRO_FAMILY, source: 'pricing', people: 21 });
        expect((await billing.getSummary(crowd)).intendedFamily).toMatchObject({ people: null });
        const { groupId } = await createTestFamily({ organizerId: crowd.id, pooled: true });
        await expect(
            billing.startGroupCheckout(crowd, groupId, { productId: PRO_FAMILY, units: 21 }),
        ).rejects.toMatchObject({ status: 400 });
        for (const people of [0, -8, 2.5]) {
            const odd = await signUp({ plan: PRO_FAMILY, source: 'pricing', people });
            expect((await billing.getSummary(odd)).intendedFamily).toMatchObject({ people: null });
        }
    });

    test('a currency that isn’t three lowercase letters, or comes without a plan, is dropped', async () => {
        const shouted = await signUp({ plan: PRO_FAMILY, source: 'pricing', currency: 'INR' });
        expect((await billing.getSummary(shouted)).intendedFamily).toEqual({
            plan: PRO_FAMILY,
            currency: null,
            people: null,
        });
        const alone = await signUp({ referral: 'FRIEND25', source: 'referral', currency: 'inr' });
        expect(
            (await rawSql(`select currency from account_intents where user_id = '${alone.id}'`))
                .rows[0],
        ).toEqual({ currency: null });
    });
});

const affiliatesNow = async () => (await growth.listAffiliates()).affiliates;
const placesOf = async (userId: string) =>
    (await (await import('./affiliate-own')).ownAffiliate(userId)).places;
const operator = { role: 'operator' as const, userId: null };

describe('affiliates', () => {
    const creator = () =>
        growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });

    const broughtInBy = (parentId: string) =>
        growthRepository.createAffiliate({
            name: 'Seller',
            slug: 'seller',
            code: 'SELLER',
            percentOff: 25,
            duration: 'forever',
            durationMonths: null,
            commissionBps: 1500,
            userId: null,
            notes: null,
            providerDiscountId: 'disc_seller',
            parentId,
        });

    test('enrolling a creator registers the discount at Polar first, as a percentage', async () => {
        const affiliate = await creator();
        expect(polar.discounts).toEqual([
            expect.objectContaining({ code: 'CREATOR25', basis_points: 2500, duration: 'forever' }),
        ]);
        expect(affiliate.providerDiscountId).toBe('disc_creator25');
        expect(affiliate.url).toBe('http://localhost:5173/go/creator');
        const landing = await growth.getOfferLanding('creator', '192.0.2.1');
        expect(landing).toMatchObject({ kind: 'affiliate', name: 'Creator', code: 'CREATOR25' });
        expect(landing?.catalogue.plans.length).toBe(2);
        // The creator's code reaches the same page as their slug.
        expect((await growth.getOfferLanding('creator25', '192.0.2.1'))?.kind).toBe('affiliate');
        expect(await growth.getOfferLanding('nobody', '192.0.2.1')).toBeNull();
    });

    /* Someone who signed up through `code` with Family Pro chosen, and made a family. */
    async function familySignup(code: string) {
        const fan = await createTestAccount();
        await growth.attributeNewAccount(fan.userId, code);
        await rawSql(
            `insert into account_intents (user_id, plan_product_id, referral_code, source) values ('${fan.userId}', '${PRO_FAMILY}', '${code}', 'referral')`,
        );
        const { groupId } = await createTestFamily({ organizerId: fan.userId, pooled: true });
        return { fan, groupId, user: userOf(fan, 'Fan') };
    }
    /* A paid order of the family's plan, as Polar delivers it: under the family's customer. */
    const familyOrder = (groupId: string, id: string, discountId: string | null) =>
        signedWebhook({
            type: 'order.paid',
            data: {
                id,
                discount_id: discountId,
                net_amount: 2000,
                currency: 'usd',
                billing_reason: discountId ? 'subscription_create' : 'subscription_cycle',
                customer: { id: `cus_${groupId}`, external_id: `group:${groupId}` },
            },
        });

    test('a creator’s sign-up with a family tier: the family checkout carries the discount, and the family’s orders pay the creator', async () => {
        await creator();
        const { fan, groupId, user } = await familySignup('creator25');
        await billing.startGroupCheckout(user, groupId, { productId: PRO_FAMILY });
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: 'disc_creator25' });
        // Taken to checkout: the intent is used, as a personal checkout uses it.
        expect(await billingRepository.getPendingIntent(fan.userId)).toBeNull();
        await billing.handleWebhook(await familyOrder(groupId, 'order_fam_1', 'disc_creator25'));
        // A renewal carries no discount: the creator is still found, through the payer.
        await billing.handleWebhook(await familyOrder(groupId, 'order_fam_2', null));
        const [row] = await affiliatesNow();
        expect(row!.stats).toMatchObject({
            orders: 2,
            earnings: { usd: { waiting: 800, ready: 0, paid: 0 } },
        });
    });

    test('a creator’s own page is sent what it shows, and nothing the operator keeps', async () => {
        const affiliate = await creator();
        const { userId } = await createTestAccount();
        await growthRepository.updateAffiliate(affiliate.id, { userId, notes: 'Met in Oslo' });
        const places = await placesOf(userId);
        expect(places).toMatchObject([{ id: affiliate.id, hasDiscount: true }]);
        expect(JSON.stringify(places)).not.toMatch(/Oslo|disc_/);
        // Invite friends has none of it, and still says so to a web app loaded before.
        expect((await growth.getReferralSummary(userId)).affiliates).toEqual([]);
        // The operator's list still has them.
        expect((await affiliatesNow())[0]).toMatchObject({ notes: 'Met in Oslo', userId });
    });

    test('pausing a creator takes down their page under both the slug and the code', async () => {
        const affiliate = await creator();
        await growth.updateAffiliate(affiliate.id, { active: false });
        // Polar still knows the code; the page must not fall back to it.
        expect(await growth.getOfferLanding('creator', '192.0.2.1')).toBeNull();
        expect(await growth.getOfferLanding('creator25', '192.0.2.1')).toBeNull();
        await growth.updateAffiliate(affiliate.id, { active: true });
        expect((await growth.getOfferLanding('creator', '192.0.2.1'))?.kind).toBe('affiliate');
    });

    test('editing the code or terms changes the discount at Polar first; a refusal changes nothing here', async () => {
        const affiliate = await creator();
        const edited = await growth.updateAffiliate(affiliate.id, {
            code: 'creator30',
            percentOff: 30,
            slug: 'ada',
        });
        expect(edited).toMatchObject({
            code: 'CREATOR30',
            percentOff: 30,
            slug: 'ada',
            providerDiscountId: 'disc_creator25',
        });
        expect(polar.calls).toContain('discounts.update:disc_creator25');
        expect(polar.discounts).toEqual([
            expect.objectContaining({
                code: 'CREATOR30',
                basis_points: 3000,
                name: 'Creator (CREATOR30)',
            }),
        ]);
        // The page follows the new slug and code; the old ones are gone.
        expect((await growth.getOfferLanding('ada', '192.0.2.1'))?.code).toBe('CREATOR30');
        expect((await growth.getOfferLanding('creator30', '192.0.2.1'))?.kind).toBe('affiliate');
        expect(await growth.getOfferLanding('creator', '192.0.2.1')).toBeNull();
        // Commission and notes are this site's alone: no call to Polar.
        polar.calls = [];
        await growth.updateAffiliate(affiliate.id, { commissionBps: 1000, notes: 'Paid monthly' });
        expect(polar.calls.filter((call) => call.startsWith('discounts.'))).toEqual([]);
        // Polar refusing the change, a code taken there a moment ago, leaves the affiliate as it was.
        polar.beforeDiscountUpdate = async () => {
            throw new PolarClientError(422, { error: 'HTTPValidationError' });
        };
        await expect(growth.updateAffiliate(affiliate.id, { code: 'taken' })).rejects.toThrow(
            /did not accept/,
        );
        expect((await affiliatesNow())[0]).toMatchObject({
            code: 'CREATOR30',
            commissionBps: 1000,
            notes: 'Paid monthly',
        });
    });

    test('nobody gets the code of an offer made at Polar, with a discount of their own or without', async () => {
        const offer = async (code: string) =>
            (await growth.getOfferLanding(code, '192.0.2.1'))?.kind;
        const ada = await creator();
        const { rows } = await rawSql(
            `insert into affiliates (name, slug, code, percent_off, duration, commission_bps)
             values ('Bare', 'bare', 'BARE', 10, 'once', 1000) returning id`,
        );
        const bare = (rows[0] as { id: string }).id;
        polar.discounts.push({ code: 'SPRING', duration: 'forever', basis_points: 1000 });
        const isTaken = { status: 409, message: expect.stringContaining('A discount at Polar') };
        for (const id of [ada.id, bare])
            for (const patch of [{ code: 'spring' }, { slug: 'spring' }])
                await expect(growth.updateAffiliate(id, patch)).rejects.toMatchObject(isTaken);
        await expect(
            growth.createAffiliate({
                name: 'New',
                slug: 'spring',
                code: 'new20',
                percentOff: 20,
                duration: 'forever',
                commissionBps: 1000,
            }),
        ).rejects.toMatchObject(isTaken);
        expect(await offer('spring')).toBe('code');
        expect(polar.discounts.map(({ code }) => code)).toEqual(['CREATOR25', 'SPRING']);

        // Not told is not free.
        polar.discountsFail = true;
        await expect(growth.updateAffiliate(bare, { code: 'bare2' })).rejects.toMatchObject({
            status: 503,
        });
        polar.discountsFail = false;
        expect((await growthRepository.getAffiliate(bare))!.code).toBe('BARE');
        await growth.updateAffiliate(bare, { code: 'bare2' });

        // Theirs at Polar already: the change went through there, and its save here was lost.
        polar.discounts[0]!.code = 'CREATOR30';
        await growth.updateAffiliate(ada.id, { code: 'creator30', slug: 'creator30' });
        expect((await growthRepository.getAffiliate(ada.id))!.code).toBe('CREATOR30');
    });

    test('the name of a creator’s page, typed as the code at sign-up, credits the creator', async () => {
        const affiliate = await creator();
        const invite = await growth.getSignupInvite('Creator', '192.0.2.1');
        expect(invite).toMatchObject({ kind: 'offer', name: 'Creator', code: 'CREATOR25' });
        const joiner = await createTestAccount();
        await growth.attributeNewAccount(joiner.userId, (invite as { code: string }).code);
        const { rows } = await rawSql(
            `select affiliate_id from referrals where referred_user_id = '${joiner.userId}'`,
        );
        expect(rows).toEqual([{ affiliate_id: affiliate.id }]);
    });

    test('whoever is above changes a code at Polar and here together, and is told that one is taken, but nothing of Polar', async () => {
        const { changePerson, ownAffiliate } = await import('./affiliate-own');
        const { userId, email } = await createTestAccount();
        const ada = await creator();
        await growth.updateAffiliate(ada.id, { userEmail: email });
        const seller = await growth.createAffiliate({
            name: 'Seller',
            slug: 'seller',
            code: 'seller',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 1500,
            parentId: ada.id,
        });
        const atPolar = () => polar.discounts.find(({ id }) => id === 'disc_seller')!;
        const theirs = async () => (await growthRepository.getAffiliate(seller.id))!;
        await changePerson(userId, seller.id, { code: 'seller2' });
        expect([atPolar().code, (await theirs()).code]).toEqual(['SELLER2', 'SELLER2']);

        // A discount of the operator's own that no affiliate has.
        polar.discounts.push({ code: 'SPRING', duration: 'forever', basis_points: 1000 });
        const change = (code: string) =>
            changePerson(userId, seller.id, { code, commissionBps: 1000 }).catch(
                (error: unknown) => error,
            );
        expect(await change('spring')).toMatchObject({
            status: 409,
            message: 'That code is taken.',
        });
        polar.discountsFail = true;
        expect(await change('summer')).toMatchObject({
            status: 503,
            message: 'That couldn’t be changed. Try again later.',
        });
        polar.discountsFail = false;
        expect(atPolar().code).toBe('SELLER2');
        expect(await theirs()).toMatchObject({ code: 'SELLER2', commissionBps: 1500 });

        // A pause ends the code at Polar, and theirs to undo brings it back.
        await changePerson(userId, seller.id, { active: false });
        expect(atPolar().ends_at).toEqual(expect.any(String));
        expect((await ownAffiliate(userId)).places[0]!.people[0]!.state).toBe('paused');
        await changePerson(userId, seller.id, { active: true });
        expect(atPolar().ends_at).toBeNull();
    });

    test('an invitation asks Polar for its code, and the yes makes the discount and the place or neither', async () => {
        const { acceptAffiliateInvite, invitePerson, openAffiliateInvite } =
            await import('./affiliate-invitations');
        const { ownAffiliate } = await import('./affiliate-own');
        const { userId, email } = await createTestAccount();
        const ada = await creator();
        await growth.updateAffiliate(ada.id, { userEmail: email, mayBringIn: true });
        const maya = await createTestAccount();
        const invite = (code: string) =>
            invitePerson(userId, ada.id, {
                email: maya.email,
                code,
                commissionBps: 1000,
                mayBringIn: false,
            }).catch((error: unknown) => error);
        const open = async () => (await ownAffiliate(userId)).places[0]!.invitations.length;

        // Ended, but Polar gives its code to nobody else.
        polar.discounts.push({
            code: 'SPRING',
            duration: 'forever',
            basis_points: 1000,
            ends_at: '2026-01-01T00:00:00Z',
        });
        expect(await invite('spring')).toMatchObject({
            status: 409,
            message: 'That code is taken.',
        });
        polar.discountsFail = true;
        expect(await invite('maya20')).toMatchObject({
            status: 503,
            message: 'That couldn’t be changed. Try again later.',
        });
        polar.discountsFail = false;
        // Its search finds every code with this one in it, a hundred a page.
        const alike = (count: number, code: string) =>
            Array.from({ length: count }, (_, n) => ({
                code: `${code}${n}`,
                duration: 'forever',
                basis_points: 1000,
            }));
        polar.discounts.push(...alike(150, 'FALL'), { code: 'FALL', duration: 'forever' });
        expect(await invite('fall')).toMatchObject({ message: 'That code is taken.' });
        polar.discounts.push(...alike(1001, 'MAYA20X'));
        expect(await invite('maya20')).toMatchObject({ status: 503 });
        polar.discounts.length = 2;
        expect(await open()).toBe(0);

        expect(await invite('maya20')).toMatchObject({ id: expect.any(String) });
        const mail = affiliateMail.at(-1)!;
        expect(mail).toMatchObject({
            to: maya.email,
            discount: { percentOff: 25, duration: 'forever', durationMonths: null },
        });
        const token = mail.inviteUrl!.split('#invite=')[1]!;
        const view = await openAffiliateInvite(maya.userId, token);
        if (view.state !== 'open') throw new Error('The invitation isn’t open.');
        expect(view.terms.hasDiscount).toBe(true);
        const accept = () =>
            acceptAffiliateInvite(maya.userId, { token, name: 'Maya', shown: view.terms }).catch(
                (error: unknown) => error,
            );
        // Somebody at Polar took the code since.
        polar.discounts.push({ code: 'MAYA20', duration: 'forever', basis_points: 1000 });
        polar.beforeDiscountCreate = async () => {
            throw new PolarClientError(422, { error: 'HTTPValidationError' });
        };
        expect(await accept()).toMatchObject({
            status: 409,
            message: 'This code can’t be used. Ask for a new invitation.',
        });
        expect(await open()).toBe(1);
        polar.discounts.pop();

        const { id } = (await accept()) as { id: string };
        expect(await growthRepository.getAffiliate(id)).toMatchObject({
            providerDiscountId: 'disc_maya20',
            percentOff: 25,
            parentId: ada.id,
        });
        expect(polar.discounts.at(-1)).toMatchObject({ code: 'MAYA20', basis_points: 2500 });
        expect(await open()).toBe(0);
    });

    test('a creator without a discount at Polar has a page and credits, and no discount is promised', async () => {
        const nia = await growthRepository.createAffiliate({
            name: 'Nia',
            slug: 'nia',
            code: 'NIA10',
            percentOff: 10,
            duration: 'once',
            durationMonths: null,
            commissionBps: 2000,
            userId: null,
            pendingEmail: null,
            notes: null,
            providerDiscountId: null,
        });
        const plain = { name: 'Nia', code: 'NIA10', terms: null };
        expect(await growth.getOfferLanding('nia', '192.0.2.1')).toMatchObject(plain);
        expect(await growth.getAffiliateOffer('nia')).toEqual(plain);
        expect(await growth.getSignupInvite('nia', '192.0.2.1')).toMatchObject(plain);
        // What none of them promised, checkout doesn't give; the creator is credited all the same.
        const joiner = await createTestAccount();
        await growth.attributeNewAccount(joiner.userId, 'NIA10');
        await billing.startCheckout({ id: joiner.userId, name: 'Jo', email: joiner.email }, PRO);
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
        const { rows } = await rawSql(
            `select affiliate_id from referrals where referred_user_id = '${joiner.userId}'`,
        );
        expect(rows).toEqual([{ affiliate_id: nia.id }]);
    });

    test('a handle another affiliate already uses, as slug or code, is refused', async () => {
        await creator();
        const other = await growth.createAffiliate({
            name: 'Other',
            slug: 'other',
            code: 'OTHER10',
            percentOff: 10,
            duration: 'once',
            commissionBps: 0,
        });
        await expect(growth.updateAffiliate(other.id, { slug: 'creator25' })).rejects.toThrow(
            /belongs to another/,
        );
        await expect(growth.updateAffiliate(other.id, { code: 'creator' })).rejects.toThrow(
            /belongs to another/,
        );
        expect(polar.calls.filter((call) => call.startsWith('discounts.update'))).toEqual([]);
    });

    test('the form’s live check answers by the rule saving applies: slug and code are one handle', async () => {
        const first = await creator();
        await growth.createAffiliate({
            name: 'Other',
            slug: 'other',
            code: 'OTHER10',
            percentOff: 10,
            duration: 'once',
            commissionBps: 0,
        });
        // Taken as a slug or a code, in any case, whichever field it is typed into.
        expect(await growth.isHandleFree('creator')).toBe(false);
        expect(await growth.isHandleFree('CREATOR')).toBe(false);
        expect(await growth.isHandleFree('creator25')).toBe(false);
        expect(await growth.isHandleFree(' Creator25 ')).toBe(false);
        expect(await growth.isHandleFree('other10')).toBe(false);
        expect(await growth.isHandleFree('nobody')).toBe(true);
        // Editing: the affiliate's own slug and code are free to it, nobody else's are.
        expect(await growth.isHandleFree('creator', first.id)).toBe(true);
        expect(await growth.isHandleFree('CREATOR25', first.id)).toBe(true);
        expect(await growth.isHandleFree('other', first.id)).toBe(false);
        expect(await growth.isHandleFree('OTHER10', first.id)).toBe(false);
    });

    test('a handle that is the edited affiliate’s own slug and another’s code is taken', async () => {
        // Enrolment refuses this pair now; rows made before it checked can still hold it.
        const ada = await growthRepository.createAffiliate({
            name: 'Ada',
            slug: 'ada',
            code: 'ADA20',
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            commissionBps: 0,
            userId: null,
            pendingEmail: null,
            notes: null,
            providerDiscountId: null,
        });
        await growthRepository.createAffiliate({
            name: 'Not Ada',
            slug: 'notada',
            code: 'ADA',
            percentOff: 20,
            duration: 'forever',
            durationMonths: null,
            commissionBps: 0,
            userId: null,
            pendingEmail: null,
            notes: null,
            providerDiscountId: null,
        });
        // Ada's own row matches too; it must not hide the code that is someone else's.
        expect(await growth.isHandleFree('ada', ada.id)).toBe(false);
        await expect(growth.updateAffiliate(ada.id, { code: 'ada' })).rejects.toThrow(
            'That code belongs to another affiliate.',
        );
    });

    test('enrolling refuses a slug or code another affiliate holds, before Polar is asked', async () => {
        await creator();
        polar.calls = [];
        await expect(
            growth.createAffiliate({
                name: 'Copycat',
                slug: 'creator25',
                code: 'COPY10',
                percentOff: 10,
                duration: 'once',
                commissionBps: 0,
            }),
        ).rejects.toThrow('That slug belongs to another affiliate.');
        await expect(
            growth.createAffiliate({
                name: 'Copycat',
                slug: 'copycat',
                code: 'creator',
                percentOff: 10,
                duration: 'once',
                commissionBps: 0,
            }),
        ).rejects.toThrow('That code belongs to another affiliate.');
        // No discount left behind at Polar for a creator who was never enrolled.
        expect(polar.calls.filter((call) => call.startsWith('discounts.create'))).toEqual([]);
        expect(polar.discounts).toHaveLength(1);
        expect(await affiliatesNow()).toHaveLength(1);
    });

    const later = () =>
        growth.createAffiliate({
            name: 'Later',
            slug: 'later',
            code: 'LATER10',
            percentOff: 10,
            duration: 'forever',
            commissionBps: 1000,
            userEmail: ' Later@HushOS.test ',
        });

    test('an email with no account yet is kept as pending, and nobody else takes it', async () => {
        const affiliate = await later();
        expect(affiliate).toMatchObject({ userId: null, pendingEmail: 'later@hushos.test' });
        // Someone else reading their own page, or the operator reading the list, links nothing.
        const stranger = await createTestAccount();
        expect(await placesOf(stranger.userId)).toEqual([]);
        expect((await affiliatesNow())[0]).toMatchObject({
            userId: null,
            pendingEmail: 'later@hushos.test',
        });
    });

    test('an account that signs up while Polar creates the discount is still linked, when the list is read', async () => {
        // The email is resolved before Polar is asked and the row written after it answers:
        // an account committed in between finds nothing to link at sign-up.
        let joined: { userId: string } | null = null;
        polar.beforeDiscountCreate = async () => {
            joined = await createTestAccount({ email: 'later@hushos.test' });
        };
        const affiliate = await later();
        expect(affiliate).toMatchObject({ userId: null, pendingEmail: 'later@hushos.test' });
        const account = joined!;
        // The dialog refreshes the list after saving: that heals it.
        expect((await affiliatesNow())[0]).toMatchObject({
            userId: account.userId,
            pendingEmail: null,
        });
        expect((await placesOf(account.userId)).map((a) => a.id)).toEqual([affiliate.id]);
    });

    test('a pending email is linked when its account reads its own page, with no step at sign-up', async () => {
        const affiliate = await later();
        // The account arrives with nothing run for it: a link at sign-up that failed, or never ran.
        const account = await createTestAccount({ email: 'later@hushos.test' });
        expect((await placesOf(account.userId)).map((a) => a.id)).toEqual([affiliate.id]);
        expect((await affiliatesNow())[0]).toMatchObject({
            userId: account.userId,
            pendingEmail: null,
        });
    });

    test('an account behind two creators sees both on its page, oldest first, each with its own earnings', async () => {
        const first = await creator();
        // The second is enrolled for an email whose account does not exist yet.
        const second = await growth.createAffiliate({
            name: 'Second channel',
            slug: 'second',
            code: 'SECOND10',
            percentOff: 10,
            duration: 'once',
            commissionBps: 1000,
            userEmail: 'fan@hushos.test',
        });
        const fan = await createTestAccount({ email: 'fan@hushos.test' });
        await growth.updateAffiliate(first.id, { userEmail: 'fan@hushos.test' });
        const buyer = await createTestAccount();
        await growthRepository.recordEarning({
            affiliateId: first.id,
            orderId: 'order_first',
            userId: buyer.userId,
            currency: 'usd',
            netAmount: 1000,
        });
        await growthRepository.recordEarning({
            affiliateId: second.id,
            orderId: 'order_second',
            userId: buyer.userId,
            currency: 'eur',
            netAmount: 500,
        });
        // The second is still pending: reading the page links it, into the same list.
        const read = await placesOf(fan.userId);
        expect(read.map((a) => a.id)).toEqual([first.id, second.id]);
        const linked = await affiliatesNow();
        expect(linked.map((a) => [a.userId, a.pendingEmail])).toEqual([
            [fan.userId, null],
            [fan.userId, null],
        ]);
        // The operator edits the older one, so its row is now the newest in the table.
        await growth.updateAffiliate(first.id, { notes: 'Paid monthly' });
        const affiliates = await placesOf(fan.userId);
        expect(affiliates.map((a) => a.id)).toEqual([first.id, second.id]);
        expect(affiliates.map((a) => a.earnings)).toMatchObject([
            { usd: { waiting: 200, paid: 0 } },
            { eur: { waiting: 50, paid: 0 } },
        ]);
        // Someone else's page lists neither.
        expect(await placesOf(buyer.userId)).toEqual([]);
    });

    /* Runs `between` once, right after the next read of an affiliate: a save landing mid-way. */
    function landsBetween(between: () => Promise<unknown>) {
        const read = growthRepository.getAffiliate;
        return vi
            .spyOn(growthRepository, 'getAffiliate')
            .mockImplementationOnce(async (...args: Parameters<typeof read>) => {
                const row = await read(...args);
                await elsewhere(between);
                return row;
            });
    }

    test('unlinking never undoes a save that landed while it ran, here or at Polar', async () => {
        await createTestAccount({ email: 'owner@hushos.test' });
        const affiliate = await creator();
        await growth.updateAffiliate(affiliate.id, { userEmail: 'owner@hushos.test' });
        polar.calls = [];
        const spy = landsBetween(() => growth.updateAffiliate(affiliate.id, { percentOff: 30 }));
        try {
            await growth.updateAffiliate(affiliate.id, { userEmail: null });
        } finally {
            spy.mockRestore();
        }
        expect((await affiliatesNow())[0]).toMatchObject({
            percentOff: 30,
            userId: null,
            pendingEmail: null,
        });
        // One change at Polar, the save's; the row says what Polar applies.
        expect(polar.calls.filter((call) => call.startsWith('discounts.'))).toEqual([
            'discounts.update:disc_creator25',
        ]);
        expect(polar.discounts).toEqual([expect.objectContaining({ basis_points: 3000 })]);
    });

    /* How long a test waits for something it expects to happen; longer on a loaded CI runner. */
    const DEADLINE = process.env.CI ? 20_000 : 5_000;
    const BUSY = 'This affiliate is being changed. Try again in a moment.';

    /* Takes every connection the app's pool has left, so any further query waits; returns the release. */
    async function fillPool(holding: number) {
        const max = db.$client.options.max ?? 10;
        const clients = await Promise.all(
            Array.from({ length: max - holding }, () => db.$client.connect()),
        );
        return () => clients.forEach((client) => client.release());
    }

    /* `work` finished before the deadline, or 'stalled'. */
    const within = (work: Promise<unknown>) =>
        Promise.race([
            work.then(() => 'done'),
            new Promise((resolve) => setTimeout(() => resolve('stalled'), DEADLINE)),
        ]);

    test('a second change of terms while the first holds the lock is refused at once, and the first one’s terms stand', async () => {
        const affiliate = await creator();
        let second: unknown = null;
        // A has read 25%/forever under the lock; B asks while A still holds it.
        const spy = landsBetween(async () => {
            second = await growth.updateAffiliate(affiliate.id, { duration: 'once' }).then(
                () => 'saved',
                (error: unknown) => error,
            );
        });
        try {
            await growth.updateAffiliate(affiliate.id, { percentOff: 30 });
        } finally {
            spy.mockRestore();
        }
        expect(second).toBeInstanceOf(billing.BillingError);
        expect(second).toMatchObject({ message: BUSY, status: 409 });
        expect((await affiliatesNow())[0]).toMatchObject({
            percentOff: 30,
            duration: 'forever',
        });
        expect(polar.discounts).toEqual([
            expect.objectContaining({ basis_points: 3000, duration: 'forever' }),
        ]);
    });

    test('a change or a removal while another process holds the lock is refused with nothing asked of Polar', async () => {
        const affiliate = await creator();
        const observer = lockObserver();
        const release = await observer.hold(growthRepository.AFFILIATE_LOCK_SPACE, affiliate.id);
        polar.calls = [];
        try {
            await expect(
                growth.updateAffiliate(affiliate.id, { percentOff: 30 }),
            ).rejects.toMatchObject({ message: BUSY, status: 409 });
            await expect(growth.removeAffiliate(affiliate.id, operator)).rejects.toMatchObject({
                message: BUSY,
                status: 409,
            });
        } finally {
            await release();
            await observer.end();
        }
        expect(polar.calls).toEqual([]);
        expect((await affiliatesNow())[0]).toMatchObject({ percentOff: 25 });
    });

    test.each(['an edit', 'a new affiliate'])(
        'a slug being saved for one affiliate is refused to another, %s, before Polar is told',
        async (second) => {
            const one = await creator();
            const other = {
                name: 'Other',
                slug: 'other',
                code: 'other10',
                percentOff: 10,
                duration: 'forever' as const,
                commissionBps: 1000,
            };
            const edited = second === 'an edit' ? await growth.createAffiliate(other) : null;
            const observer = lockObserver();
            let late: Promise<unknown> = Promise.resolve();
            // The first save has found the slug free, and waits on Polar.
            polar.beforeDiscountUpdate = async () => {
                polar.calls = [];
                late = (
                    edited
                        ? growth.updateAffiliate(edited.id, { slug: 'shared', percentOff: 40 })
                        : growth.createAffiliate({ ...other, slug: 'shared' })
                ).catch((error: unknown) => error);
                const until = Date.now() + DEADLINE;
                while (!(await observer.waitingOn(''))) {
                    if (Date.now() > until) throw new Error('The second save never waited.');
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
            };
            try {
                await growth.updateAffiliate(one.id, { slug: 'shared', percentOff: 30 });
                expect(await late).toMatchObject({
                    message: 'That slug belongs to another affiliate.',
                });
            } finally {
                await late;
                await observer.end();
            }
            expect(polar.calls).toEqual([]);
            expect(polar.discounts.map((discount) => discount.basis_points)).toEqual(
                edited ? [3000, 1000] : [3000],
            );
        },
        60_000,
    );

    test('a slug or code waits a while for another being saved, then says to try again; nothing else waits', async () => {
        const affiliate = await creator();
        const observer = lockObserver();
        await observer.query('select pg_advisory_lock($1::int, 0)', [
            growthRepository.HANDLES_LOCK_SPACE,
        ]);
        const refused = {
            message: 'Another affiliate is being saved. Try again in a moment.',
            status: 409,
        };
        try {
            await growth.updateAffiliate(affiliate.id, { percentOff: 30 });
            polar.calls = [];
            await Promise.all([
                expect(
                    growth.updateAffiliate(affiliate.id, { code: 'creator30' }),
                ).rejects.toMatchObject(refused),
                expect(
                    growth.createAffiliate({
                        name: 'Other',
                        slug: 'other',
                        code: 'other10',
                        percentOff: 10,
                        duration: 'forever',
                        commissionBps: 1000,
                    }),
                ).rejects.toMatchObject(refused),
            ]);
            expect(polar.calls).toEqual([]);
        } finally {
            await observer.end();
        }
        expect(polar.discounts).toEqual([expect.objectContaining({ basis_points: 3000 })]);
    }, 60_000);

    test('a locked change that looks up a handle and an email finishes with the rest of the pool taken', async () => {
        const owner = await createTestAccount({ email: 'owner@hushos.test' });
        const affiliate = await creator();
        let release = () => {};
        // Under the lock, every other connection is taken: the change has its own, and only that.
        const spy = landsBetween(async () => {
            release = await fillPool(1);
        });
        const change = growth.updateAffiliate(affiliate.id, {
            code: 'creator30',
            userEmail: 'owner@hushos.test',
        });
        try {
            expect(await within(change)).toBe('done');
        } finally {
            release();
            spy.mockRestore();
            // A stalled change resumes once the pool is free: settled here, not in the next test.
            await change.catch(() => {});
        }
        expect((await affiliatesNow())[0]).toMatchObject({
            code: 'CREATOR30',
            userId: owner.userId,
        });
    }, 60_000);

    test('a locked removal that checks what is owed finishes with the rest of the pool taken', async () => {
        const affiliate = await creator();
        let release = () => {};
        const spy = landsBetween(async () => {
            release = await fillPool(1);
        });
        const removal = growth.removeAffiliate(affiliate.id, operator);
        try {
            expect(await within(removal)).toBe('done');
        } finally {
            release();
            spy.mockRestore();
            // A stalled removal resumes once the pool is free: settled here, not in the next test.
            await removal.catch(() => {});
        }
        expect(await affiliatesNow()).toEqual([]);
    }, 60_000);

    test('a sale pays everyone above the seller, by the rates of when Polar says it was paid, however late it is delivered', async () => {
        const top = await creator();
        const seller = await broughtInBy(top.id);
        const [personal, family] = await Promise.all([createTestAccount(), createTestAccount()]);
        for (const fan of [personal, family])
            await growth.attributeNewAccount(fan.userId, 'seller');
        const { groupId } = await createTestFamily({ organizerId: family.userId, pooled: true });
        const paidAt = new Date().toISOString();
        await new Promise((resolve) => setTimeout(resolve, 20));
        await growth.updateAffiliate(top.id, { commissionBps: 500 });
        const deliver = async (id: string, customer: string, timestamp?: string) => {
            const paid = await signedWebhook({
                type: 'order.paid',
                timestamp,
                data: {
                    id,
                    discount_id: null,
                    net_amount: 1000,
                    currency: 'usd',
                    billing_reason: 'subscription_cycle',
                    metadata: { hushos_payer: family.userId },
                    customer: { id: `cus_${id}`, external_id: customer },
                },
            });
            expect((await billing.handleWebhook(paid)).status).toBe(200);
            const { rows } = await rawSql(
                `select affiliate_id, commission_amount from affiliate_earnings where order_id = '${id}' order by depth`,
            );
            return rows;
        };
        const then = [
            { affiliate_id: seller.id, commission_amount: 150 },
            { affiliate_id: top.id, commission_amount: 50 },
        ];
        expect(await deliver('order_mine', personal.userId, paidAt)).toEqual(then);
        expect(await deliver('order_family', `group:${groupId}`, paidAt)).toEqual(then);
        // The day Polar says, which the refund window counts from; not the day it got here.
        const { rows: days } = await rawSql(
            `select distinct order_paid_at from affiliate_earnings`,
        );
        expect(days.map((day) => new Date(day.order_paid_at))).toEqual([new Date(paidAt)]);
        const now = [
            { affiliate_id: seller.id, commission_amount: 50 },
            { affiliate_id: top.id, commission_amount: 0 },
        ];
        expect(await deliver('order_now', personal.userId, new Date().toISOString())).toEqual(now);
        // A time it can't read counts as now.
        expect(await deliver('order_odd', personal.userId, 'soon')).toEqual(now);
    });

    test('renewals of a customer who only typed a code go on paying after the code changed, after a new discount for it, and after a removal', async () => {
        const top = await creator();
        const seller = await broughtInBy(top.id);
        // Signed up through nobody: the discount on the order is all that says whose customer it is.
        const customer = await createTestAccount();
        let orders = 0;
        const renewal = async (discount: string) => {
            const id = `order_renewal_${(orders += 1)}`;
            const paid = await signedWebhook({
                type: 'order.paid',
                timestamp: new Date().toISOString(),
                data: {
                    id,
                    discount_id: discount,
                    net_amount: 1000,
                    currency: 'usd',
                    billing_reason: 'subscription_cycle',
                    customer: { id: 'cus_typed', external_id: customer.userId },
                },
            });
            expect((await billing.handleWebhook(paid)).status).toBe(200);
            const { rows } = await rawSql(
                `select affiliate_id, commission_amount from affiliate_earnings where order_id = '${id}' order by depth`,
            );
            return rows.map((row) => [row.affiliate_id, row.commission_amount]);
        };
        const both = [
            [seller.id, 150],
            [top.id, 50],
        ];
        await growth.updateAffiliate(top.id, { code: 'RENAMED' });
        expect(await renewal('disc_creator25')).toEqual([[top.id, 200]]);

        for (const providerDiscountId of ['disc_second', 'disc_third'])
            await growthRepository.updateAffiliate(seller.id, { providerDiscountId });
        const every = ['disc_seller', 'disc_second', 'disc_third'];
        for (const discount of every) expect(await renewal(discount)).toEqual(both);

        await growthRepository.endAffiliate(seller.id, operator);
        for (const discount of every) expect(await renewal(discount)).toEqual(both);
        // Where an operator ended their earning too, whoever is above still has their own part.
        await growthRepository.endAffiliate(seller.id, operator, { stopEarning: true });
        for (const discount of every) expect(await renewal(discount)).toEqual([[top.id, 50]]);
        // One of nobody's says nothing: they are still the customer of whose code they used last.
        expect(await renewal('disc_nobody')).toEqual([[top.id, 50]]);
    });

    describe('an order that names no affiliate any more', () => {
        const DAY_MS = 86_400_000;
        const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS).toISOString();
        let orders = 0;
        /* An order as Polar delivers it, and who earned what of it. */
        async function paid(
            customer: string,
            discountId: string | null,
            more: { net?: number; at?: string; payer?: string } = {},
        ) {
            const id = `order_later_${(orders += 1)}`;
            const request = await signedWebhook({
                type: 'order.paid',
                timestamp: more.at ?? new Date().toISOString(),
                data: {
                    id,
                    discount_id: discountId,
                    net_amount: more.net ?? 1000,
                    currency: 'usd',
                    billing_reason: 'subscription_cycle',
                    metadata: more.payer ? { hushos_payer: more.payer } : {},
                    customer: { id: 'cus_later', external_id: customer },
                },
            });
            expect((await billing.handleWebhook(request)).status).toBe(200);
            const { rows } = await rawSql(
                `select affiliate_id, commission_amount from affiliate_earnings where order_id = '${id}' order by depth`,
            );
            return rows.map((row) => [row.affiliate_id, row.commission_amount]);
        }

        test('pays the one whose code the customer used, from a first month of nothing on, and offers them nothing', async () => {
            const top = await creator();
            const seller = await broughtInBy(top.id);
            const { userId } = await createTestAccount();
            expect(await paid(userId, null)).toEqual([]);
            expect(await paid(userId, 'disc_seller', { net: 0 })).toEqual([]);
            expect(await paid(userId, null)).toEqual([
                [seller.id, 150],
                [top.id, 50],
            ]);
            // Their next checkout has no discount for it, and the seller brought in one person.
            expect(await billing.discountFor(userId)).toBeNull();
            const shown = (await affiliatesNow()).find(({ id }) => id === seller.id)!;
            expect(shown.stats).toMatchObject({ signups: 1, orders: 1 });
        });

        test('goes by the sign-up first, and by an order’s own discount before that', async () => {
            const top = await creator();
            const seller = await broughtInBy(top.id);
            const { userId } = await createTestAccount();
            await growth.attributeNewAccount(userId, 'creator25');
            expect(await paid(userId, 'disc_seller')).toEqual([
                [seller.id, 150],
                [top.id, 50],
            ]);
            expect(await paid(userId, null)).toEqual([[top.id, 200]]);
            // Which made them nobody else's: the code they used last is still the seller's.
            expect((await rawSql('select affiliate_id from affiliate_customers')).rows).toEqual([
                { affiliate_id: seller.id },
            ]);
        });

        test('goes by the code used last before it was paid, however late either is delivered', async () => {
            const top = await creator();
            const seller = await broughtInBy(top.id);
            const { userId } = await createTestAccount();
            const sellers = [
                [seller.id, 150],
                [top.id, 50],
            ];
            expect(await paid(userId, 'disc_seller', { at: daysAgo(2) })).toEqual(sellers);
            expect(await paid(userId, 'disc_creator25', { at: daysAgo(5) })).toEqual([
                [top.id, 200],
            ]);
            expect(await paid(userId, null, { at: daysAgo(6) })).toEqual([]);
            expect(await paid(userId, null, { at: daysAgo(3) })).toEqual([[top.id, 200]]);
            expect(await paid(userId, null, { at: daysAgo(1) })).toEqual(sellers);
        });

        test('without a time Polar says, counts from when it first got here', async () => {
            await creator();
            const { userId } = await createTestAccount();
            await paid(userId, 'disc_creator25', { at: 'soon' });
            const { rows } = await rawSql(
                `select (select date_trunc('milliseconds', received_at) from billing_webhook_events) = all (
                    select order_paid_at from affiliate_customers
                    union all select order_paid_at from affiliate_earnings
                ) as same, (select count(*)::int from affiliate_customers) as kept`,
            );
            expect(rows).toEqual([{ same: true, kept: 1 }]);
        });

        test('of somebody in the seller’s own chain pays nobody, as the one with the discount did', async () => {
            const top = await creator();
            const seller = await broughtInBy(top.id);
            const { userId } = await createTestAccount();
            await growthRepository.updateAffiliate(seller.id, { userId });
            expect(await paid(userId, 'disc_seller')).toEqual([]);
            expect(await paid(userId, null)).toEqual([]);
        });

        test('of a family is of whoever was at its checkout, and of nobody where that isn’t said', async () => {
            const affiliate = await creator();
            const [payer, heir] = await Promise.all([createTestAccount(), createTestAccount()]);
            const { groupId } = await createTestFamily({
                organizerId: payer.userId,
                pooled: true,
            });
            await billing.startGroupCheckout(userOf(payer, 'Payer'), groupId, {
                productId: PRO_FAMILY,
            });
            const family = `group:${groupId}`;
            const customers = async () =>
                (await rawSql('select user_id from affiliate_customers')).rows;
            // Whoever pays the family now may not be who used the code: it is kept for nobody.
            expect(await paid(family, 'disc_creator25')).toEqual([[affiliate.id, 200]]);
            expect(await customers()).toEqual([]);
            const by = { payer: heir.userId };
            expect(await paid(family, 'disc_creator25', by)).toEqual([[affiliate.id, 200]]);
            expect(await customers()).toEqual([{ user_id: heir.userId }]);
            expect(await paid(family, null, by)).toEqual([[affiliate.id, 200]]);
            // Nor does what the present payer bought for themselves say whose the family's order is.
            expect(await paid(payer.userId, 'disc_creator25')).toEqual([[affiliate.id, 200]]);
            expect(await paid(payer.userId, null)).toEqual([[affiliate.id, 200]]);
            expect(await paid(family, null)).toEqual([]);
        });

        test('still pays an affiliate removed since: a code somebody used keeps their place in the books', async () => {
            const affiliate = await creator();
            const { userId } = await createTestAccount();
            expect(await paid(userId, 'disc_creator25', { net: 0 })).toEqual([]);
            // Polar itself counts nobody here: what HushOS keeps is enough.
            expect(await growth.removeAffiliate(affiliate.id, operator)).toEqual({
                removed: 'ended',
            });
            expect(await paid(userId, null)).toEqual([[affiliate.id, 200]]);
        });
    });

    test('an edit the tree refuses changes nothing at Polar, and says whose rate to raise first', async () => {
        const top = await creator();
        const owner = await createTestAccount({ email: 'owner@hushos.test' });
        await growth.updateAffiliate(top.id, { userEmail: 'owner@hushos.test' });
        const seller = await broughtInBy(top.id);
        polar.calls = [];
        await expect(
            growth.updateAffiliate(seller.id, { percentOff: 40, commissionBps: 2500 }),
        ).rejects.toMatchObject({
            status: 409,
            message:
                'Creator gets 20%, and nobody below can get more. Raise the rate of Creator first.',
        });
        await expect(
            growth.updateAffiliate(seller.id, { code: 'mine', userEmail: 'owner@hushos.test' }),
        ).rejects.toMatchObject({
            status: 409,
            message: 'That account already has a place in this tree.',
        });
        // Without a term in it, the same words.
        await expect(
            growth.updateAffiliate(seller.id, { userEmail: 'owner@hushos.test' }),
        ).rejects.toBeInstanceOf(billing.BillingError);
        expect(polar.calls).toEqual([]);
        expect(await growthRepository.getAffiliate(seller.id)).toMatchObject({
            code: 'SELLER',
            percentOff: 25,
            commissionBps: 1500,
            userId: null,
        });
        expect((await growthRepository.getAffiliate(top.id))?.userId).toBe(owner.userId);
    });

    test('a checkout carries the code of somebody brought in only while it works', async () => {
        const top = await creator();
        const seller = await broughtInBy(top.id);
        polar.discounts.push({ id: 'disc_seller', code: 'SELLER', duration: 'forever' });
        const fan = await createTestAccount();
        await growth.attributeNewAccount(fan.userId, 'seller');
        expect(await billing.discountFor(fan.userId)).toBe('disc_seller');
        await growth.updateAffiliate(top.id, { active: false });
        expect(await billing.discountFor(fan.userId)).toBeNull();
        await growth.updateAffiliate(top.id, { active: true });
        expect(await billing.discountFor(fan.userId)).toBe('disc_seller');
        // At once, whether Polar has heard of it or not.
        await growthRepository.endAffiliate(seller.id, operator);
        expect(await billing.discountFor(fan.userId)).toBeNull();
        expect(await growth.getOfferLanding('seller', '192.0.2.1')).toBeNull();
    });

    test.each([
        ['at the top', { below: false, timed: true }],
        ['below somebody', { below: true, timed: true }],
        ['below somebody, with no payment time,', { below: true, timed: false }],
    ])(
        'an order paid in the moment its affiliate %s is deleted is never deleted with it: it is logged once to pay by hand',
        async (_, { below, timed }) => {
            const top = await creator();
            const affiliate = below ? await broughtInBy(top.id) : top;
            if (below)
                polar.discounts.push({ id: 'disc_seller', code: 'SELLER', duration: 'once' });
            // The customer came through somebody else, whom a later delivery would find instead.
            const other = await growth.createAffiliate({
                name: 'Other',
                slug: 'other',
                code: 'other10',
                percentOff: 10,
                duration: 'forever',
                commissionBps: 1000,
            });
            const fan = await createTestAccount();
            await growth.attributeNewAccount(fan.userId, other.code);
            const paidAt = new Date();
            const deliver = async () =>
                billing.handleWebhook(
                    await signedWebhook({
                        type: 'order.paid',
                        ...(timed ? { timestamp: paidAt.toISOString() } : {}),
                        data: {
                            id: 'order_late',
                            discount_id: affiliate.providerDiscountId,
                            net_amount: 1000,
                            currency: 'usd',
                            billing_reason: 'subscription_create',
                            customer: { id: 'cus_fan', external_id: fan.userId },
                        },
                    }),
                );
            // Lowered since it was paid: what is owed is as it was then.
            await new Promise((resolve) => setTimeout(resolve, 20));
            await growth.updateAffiliate(affiliate.id, { commissionBps: 500 });
            const observer = lockObserver();
            const error = vi.spyOn(log, 'error').mockImplementation(() => {});
            let delivered: Promise<unknown> = Promise.resolve();
            // The removal has found nothing at the last look, and holds the row as it goes.
            const remove = growthRepository.deleteAffiliate;
            const spy = vi.spyOn(growthRepository, 'deleteAffiliate');
            spy.mockImplementationOnce(async (...args) => {
                delivered = elsewhere(() => deliver().catch((error: unknown) => error));
                // Its earning must wait for the removal: seen blocked on the affiliate's row.
                const until = Date.now() + DEADLINE;
                while (!(await observer.waitingOn('affiliate_earnings'))) {
                    if (Date.now() > until)
                        throw new Error('The earning was never held back by the removal.');
                    await new Promise((resolve) => setTimeout(resolve, 20));
                }
                return remove(...args);
            });
            try {
                expect(await growth.removeAffiliate(affiliate.id, operator)).toEqual({
                    removed: 'deleted',
                });
                const response = await delivered;
                // Nothing is recorded for an affiliate that is gone, and nothing loops: the
                // delivery is taken, and what would have been owed is left for the operator.
                expect(response).toBeInstanceOf(Response);
                expect((response as Response).status).toBe(200);
                // Again, as Polar may: the affiliate it finds now is paid nothing for it.
                expect((await deliver()).status).toBe(200);
                const own = timed ? (below ? 150 : 200) : 50;
                expect(error).toHaveBeenCalledExactlyOnceWith({
                    message:
                        'Commission not recorded: its affiliate was removed while the order was paid. Pay it by hand if it is owed',
                    billing: {
                        order: 'order_late',
                        discount: affiliate.providerDiscountId,
                        affiliate: affiliate.id,
                        code: affiliate.code,
                        currency: 'usd',
                        owed: [
                            { affiliate: affiliate.id, amount: own },
                            ...(below ? [{ affiliate: top.id, amount: 200 - own }] : []),
                        ],
                    },
                });
            } finally {
                spy.mockRestore();
                error.mockRestore();
                await observer.end();
            }
            const [earnings] = (await rawSql(`select count(*)::int as n from affiliate_earnings`))
                .rows as { n: number }[];
            expect(earnings!.n).toBe(0);
        },
        60_000,
    );

    test('an order paid while an edit waits on Polar isn’t held up, and pays the old rate whenever it is delivered', async () => {
        const affiliate = await creator();
        const paid = async (id: string, at: Date) => {
            const delivery = await signedWebhook({
                type: 'order.paid',
                timestamp: at.toISOString(),
                data: {
                    id,
                    discount_id: 'disc_creator25',
                    net_amount: 1000,
                    currency: 'usd',
                    billing_reason: 'subscription_cycle',
                    customer: { id: 'cus_fan', external_id: null },
                },
            });
            expect((await billing.handleWebhook(delivery)).status).toBe(200);
        };
        let meanwhile = new Date();
        let work: Promise<void> = Promise.resolve();
        let went: unknown;
        polar.beforeDiscountUpdate = async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
            meanwhile = new Date();
            work = paid('order_during', meanwhile);
            went = await within(work);
            await new Promise((resolve) => setTimeout(resolve, 20));
        };
        // The code changes too, which nothing recorded for the affiliate waits for.
        await growth.updateAffiliate(affiliate.id, { code: 'creator30', commissionBps: 1000 });
        await work;
        expect(went).toBe('done');
        await paid('order_told_later', meanwhile);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await paid('order_after', new Date());
        const { rows } = await rawSql(
            `select order_id, commission_amount from affiliate_earnings order by commission_amount desc, order_id`,
        );
        expect(rows.map((row) => [row.order_id, row.commission_amount])).toEqual([
            ['order_during', 200],
            ['order_told_later', 200],
            ['order_after', 100],
        ]);
    }, 60_000);

    test('an order whose account is deleted while its earning waits is recorded with no account, for the live affiliate', async () => {
        const affiliate = await creator();
        const fan = await createTestAccount();
        const observer = lockObserver();
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            // The account's deletion holds its row; the order.paid's earning waits on it.
            await observer.query('begin');
            await observer.query('select 1 from users where id = $1 for update', [fan.userId]);
            const paid = await signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_orphan',
                    discount_id: 'disc_creator25',
                    net_amount: 1000,
                    currency: 'usd',
                    billing_reason: 'subscription_create',
                    customer: { id: 'cus_fan', external_id: fan.userId },
                },
            });
            const delivered = billing.handleWebhook(paid).catch((failure: unknown) => failure);
            const until = Date.now() + DEADLINE;
            while (!(await observer.waitingOn('users'))) {
                if (Date.now() > until) throw new Error('The earning never waited on the account.');
                await new Promise((resolve) => setTimeout(resolve, 20));
            }
            await observer.query('delete from users where id = $1', [fan.userId]);
            await observer.query('commit');
            const response = await delivered;
            expect(response).toBeInstanceOf(Response);
            expect((response as Response).status).toBe(200);
            // The affiliate is still there: nothing to pay by hand, nothing logged.
            expect(error).not.toHaveBeenCalled();
        } finally {
            error.mockRestore();
            await observer.end();
        }
        const [row] = await affiliatesNow();
        expect(row!.id).toBe(affiliate.id);
        expect(row!.stats).toMatchObject({
            orders: 1,
            earnings: { usd: { waiting: 200, ready: 0, paid: 0 } },
        });
        const earnings = (await rawSql(`select order_id, user_id from affiliate_earnings`))
            .rows as { order_id: string; user_id: string | null }[];
        expect(earnings).toEqual([{ order_id: 'order_orphan', user_id: null }]);
    }, 60_000);

    test('pausing never undoes a save that landed while it ran, here or at Polar', async () => {
        const affiliate = await creator();
        polar.calls = [];
        const spy = landsBetween(() => growth.updateAffiliate(affiliate.id, { percentOff: 30 }));
        try {
            await growth.updateAffiliate(affiliate.id, { active: false });
        } finally {
            spy.mockRestore();
        }
        expect((await affiliatesNow())[0]).toMatchObject({
            percentOff: 30,
            active: false,
        });
        // The save's, then the pause's own.
        expect(polar.calls.filter((call) => call.startsWith('discounts.'))).toEqual([
            'discounts.update:disc_creator25',
            'discounts.update:disc_creator25',
        ]);
        expect(polar.discounts).toEqual([
            expect.objectContaining({ basis_points: 3000, ends_at: expect.any(String) }),
        ]);
    });

    test('unlinking clears the linked account and a pending email alike', async () => {
        const owner = await createTestAccount({ email: 'owner@hushos.test' });
        const affiliate = await creator();
        await growth.updateAffiliate(affiliate.id, { userEmail: 'owner@hushos.test' });
        expect(await growth.updateAffiliate(affiliate.id, { userEmail: null })).toMatchObject({
            userId: null,
            pendingEmail: null,
        });
        expect(await placesOf(owner.userId)).toEqual([]);
        await growth.updateAffiliate(affiliate.id, { userEmail: 'someone@hushos.test' });
        expect(await growth.updateAffiliate(affiliate.id, { userEmail: null })).toMatchObject({
            userId: null,
            pendingEmail: null,
        });
        // A cancelled email is not linked later, when an account with it does sign up.
        const someone = await createTestAccount({ email: 'someone@hushos.test' });
        expect(await placesOf(someone.userId)).toEqual([]);
        expect((await affiliatesNow())[0]).toMatchObject({ userId: null });
    });

    test('editing the account: an existing email links at once, an unknown one replaces the link with a pending one, none keeps it', async () => {
        const owner = await createTestAccount({ email: 'owner@hushos.test' });
        const affiliate = await creator();
        expect(
            await growth.updateAffiliate(affiliate.id, { userEmail: 'OWNER@hushos.test' }),
        ).toMatchObject({ userId: owner.userId, pendingEmail: null });
        // A patch without the email (the form left empty) keeps the linked account.
        expect(await growth.updateAffiliate(affiliate.id, { notes: 'Paid monthly' })).toMatchObject(
            { userId: owner.userId, pendingEmail: null },
        );
        const moved = await growth.updateAffiliate(affiliate.id, { userEmail: 'new@hushos.test' });
        expect(moved).toMatchObject({ userId: null, pendingEmail: 'new@hushos.test' });
        // The old account no longer sees the creator's earnings.
        expect(await placesOf(owner.userId)).toEqual([]);
    });

    test('removing somebody nothing came of deletes them and their discount, and frees the code', async () => {
        const affiliate = await creator();
        expect(await growth.removeAffiliate(affiliate.id, operator)).toEqual({
            removed: 'deleted',
        });
        expect(polar.discounts).toEqual([]);
        expect(await affiliatesNow()).toEqual([]);
        expect(await growth.getOfferLanding('creator25', '192.0.2.1')).toBeNull();
        expect((await creator()).code).toBe('CREATOR25');
    });

    test('removing somebody who sold keeps what they are owed, ends their code, and frees nothing', async () => {
        const affiliate = await creator();
        const fan = await createTestAccount();
        await growth.attributeNewAccount(fan.userId, 'creator25');
        await growthRepository.recordEarning({
            affiliateId: affiliate.id,
            orderId: 'order_1',
            userId: fan.userId,
            currency: 'usd',
            netAmount: 1000,
        });
        expect(await growth.removeAffiliate(affiliate.id, operator)).toEqual({ removed: 'ended' });
        expect((await affiliatesNow())[0]).toMatchObject({
            endedAt: expect.any(String),
            earningEndedAt: null,
            live: false,
            codeSettled: true,
            stats: { earnings: { usd: { waiting: 200 } } },
        });
        expect(endsAt()).toBeLessThan(Date.now() + 61_000);
        expect(await growth.getOfferLanding('creator', '192.0.2.1')).toBeNull();
        await expect(creator()).rejects.toThrow(/belongs to another/);
        // They earn on until an operator ends that too, later as well as at once.
        await growth.removeAffiliate(affiliate.id, operator, { stopEarning: true });
        expect((await affiliatesNow())[0]!.earningEndedAt).toEqual(expect.any(String));
    });

    /* When the only discount at Polar ends; not a number while it doesn't. */
    const endsAt = () => Date.parse(String(polar.discounts[0]!.ends_at));

    test('a pause ends the code at Polar a little ahead, and a resume brings it back before it is promised again', async () => {
        const affiliate = await creator();
        const fan = await createTestAccount();
        await growth.attributeNewAccount(fan.userId, 'creator25');
        const before = Date.now();
        const paused = await growth.updateAffiliate(affiliate.id, { active: false });
        expect(paused).toMatchObject({ live: false, codeSettled: true });
        // Later than when it was asked, or Polar could refuse a moment that has passed.
        expect(endsAt()).toBeGreaterThan(before + 30_000);
        expect(endsAt()).toBeLessThan(Date.now() + 61_000);
        // The code, id and terms stay, for who has the discount already.
        expect(polar.discounts[0]).toMatchObject({ code: 'CREATOR25', basis_points: 2500 });
        polar.beforeDiscountUpdate = async () => {
            // Active here, not yet at Polar: a checkout that carried it now would be refused whole.
            expect((await affiliatesNow())[0]).toMatchObject({ live: true, codeSettled: false });
            expect(await billing.discountFor(fan.userId)).toBeNull();
            expect((await growth.getOfferLanding('creator', '192.0.2.1'))?.terms).toBeNull();
        };
        expect(await growth.updateAffiliate(affiliate.id, { active: true })).toMatchObject({
            live: true,
            codeSettled: true,
        });
        expect(polar.discounts[0]!.ends_at).toBeNull();
        expect(await billing.discountFor(fan.userId)).toBe('disc_creator25');
        // Once each, and nothing is left for the worker.
        polar.calls = [];
        expect(await growth.settleAffiliates()).toMatchObject({ ended: 0, resumed: 0 });
        expect(polar.calls).toEqual([]);
    });

    test('pausing somebody ends the codes of everybody below; one paused for themselves stays so when that ends', async () => {
        const top = await creator();
        const { id: seller } = await growth.createAffiliate(
            {
                name: 'Seller',
                slug: 'seller',
                code: 'seller',
                commissionBps: 1500,
                parentId: top.id,
            },
            operator,
        );
        const { id: other } = await growth.createAffiliate(
            { name: 'Other', slug: 'other', code: 'other', commissionBps: 1500, parentId: top.id },
            operator,
        );
        const ended = () =>
            polar.discounts
                .filter((d) => d.ends_at)
                .map((d) => d.code)
                .sort();
        await growth.updateAffiliate(other, { active: false });
        expect(ended()).toEqual(['OTHER']);
        await growth.updateAffiliate(top.id, { active: false });
        expect(ended()).toEqual(['CREATOR25', 'OTHER', 'SELLER']);
        await growth.updateAffiliate(top.id, { active: true });
        expect(ended()).toEqual(['OTHER']);
        // Away from under a pause, a code works again.
        await growth.updateAffiliate(top.id, { active: false });
        await growth.moveAffiliate(seller, null, operator);
        expect(ended()).toEqual(['CREATOR25', 'OTHER']);
        // And who comes under the one above when somebody paused goes.
        await growth.moveAffiliate(seller, top.id, operator);
        expect(ended()).toEqual(['CREATOR25', 'OTHER', 'SELLER']);
        await growth.removeAffiliate(top.id, operator);
        expect(ended()).toEqual(['CREATOR25', 'OTHER']);
    });

    test('Polar refusing leaves the pause standing, says so once a day, and the worker asks again when it is due', async () => {
        const affiliate = await creator();
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const refuse = () => {
            polar.beforeDiscountUpdate = async () => {
                throw new PolarClientError(403, { error: 'insufficient_scope' });
            };
        };
        const due = () =>
            rawSql(
                `update affiliates set provider_discount_refused = jsonb_set(provider_discount_refused, '{nextAt}', to_jsonb(now()::text))`,
            );
        try {
            refuse();
            const paused = await growth.updateAffiliate(affiliate.id, { active: false });
            expect(paused).toMatchObject({ active: false, codeSettled: false });
            expect(error).toHaveBeenCalledOnce();
            expect(error.mock.calls[0]![0]).toMatchObject({
                message: expect.stringMatching(/can still be typed.*discounts:write/),
                billing: { affiliate: affiliate.id, discount: 'disc_creator25' },
            });
            // Not asked again at every run.
            polar.calls = [];
            expect(await growth.settleAffiliates()).toMatchObject({ refused: 0, ended: 0 });
            expect(polar.calls).toEqual([]);
            await due();
            refuse();
            expect(await growth.settleAffiliates()).toMatchObject({ refused: 1, ended: 0 });
            expect(error).toHaveBeenCalledOnce();
            await due();
            expect(await growth.settleAffiliates()).toMatchObject({ refused: 0, ended: 1 });
        } finally {
            error.mockRestore();
        }
        expect(endsAt()).toBeGreaterThan(Date.now());
        expect((await affiliatesNow())[0]).toMatchObject({ codeSettled: true });
    });

    test('an answer that doesn’t say the code has ended is no end, whatever its status', async () => {
        const affiliate = await creator();
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            // Then the other way round: the end date stays, so a checkout that carried it is refused.
            for (const active of [false, true]) {
                polar.ignoresDiscountEnd = true;
                expect(await growth.updateAffiliate(affiliate.id, { active })).toMatchObject({
                    live: active,
                    codeSettled: false,
                });
                expect(await growth.settleDiscount(affiliate.id)).toBe('refused');
                polar.ignoresDiscountEnd = false;
                await rawSql(`update affiliates set provider_discount_refused = null`);
                expect(await growth.settleAffiliates()).toMatchObject(
                    active ? { resumed: 1 } : { ended: 1 },
                );
            }
        } finally {
            error.mockRestore();
            polar.ignoresDiscountEnd = false;
        }
    });

    test.each([
        ['resumed while its pause is told to Polar', [false, true]],
        ['paused while its resume is told to Polar', [true, false]],
    ])('%s: Polar ends up with the last wish', async (_, [first, last]) => {
        const affiliate = await creator();
        if (first) await growth.updateAffiliate(affiliate.id, { active: false });
        let second: unknown = null;
        polar.beforeDiscountUpdate = async () => {
            second = await growth.updateAffiliate(affiliate.id, { active: last });
        };
        await growth.updateAffiliate(affiliate.id, { active: first });
        // The other server's click: saved, and not asked for while this one was, or two answers
        // could be written down in another order than Polar gave them.
        expect(second).toMatchObject({ active: last, codeSettled: false });
        expect(Boolean(polar.discounts[0]!.ends_at)).toBe(!last);
        expect((await affiliatesNow())[0]).toMatchObject({ live: last, codeSettled: true });
    });

    test('a pause this server died in the middle of is finished by the worker, whatever Polar took', async () => {
        const affiliate = await creator();
        for (const taken of [true, false]) {
            // Saved and announced; whether Polar heard, nobody wrote down.
            await growthRepository.updateAffiliate(affiliate.id, { active: false });
            await growthRepository.askForDiscount(affiliate.id);
            polar.discounts[0]!.ends_at = taken ? new Date().toISOString() : null;
            // Resumed before the worker came: what Polar has isn't taken for granted.
            await growthRepository.updateAffiliate(affiliate.id, { active: true });
            expect((await affiliatesNow())[0]!.codeSettled).toBe(false);
            expect(await growth.settleAffiliates()).toMatchObject({ resumed: 1 });
            expect(polar.discounts[0]!.ends_at).toBeNull();
        }
    });

    test('a discount deleted at Polar: a pause has nothing to end, a resume says there is no discount, and renewals still count', async () => {
        const affiliate = await creator();
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            polar.discounts = [];
            expect(await growth.updateAffiliate(affiliate.id, { active: false })).toMatchObject({
                codeSettled: true,
                providerDiscountId: 'disc_creator25',
            });
            expect(await growth.updateAffiliate(affiliate.id, { active: true })).toMatchObject({
                live: true,
                providerDiscountId: null,
            });
            expect(warn).toHaveBeenCalledTimes(2);
        } finally {
            warn.mockRestore();
        }
        expect(await growthRepository.findAffiliateByDiscount('disc_creator25')).toMatchObject({
            id: affiliate.id,
        });
    });

    /* A payment on a subscription that has had the creator's discount since before. */
    const renewal = (id: string) =>
        signedWebhook({
            type: 'order.paid',
            data: {
                id,
                discount_id: 'disc_creator25',
                net_amount: 1000,
                currency: 'usd',
                billing_reason: 'subscription_cycle',
                customer: { id: 'cus_old', external_id: 'not-an-account' },
            },
        });

    test.each(['paused', 'removed'])(
        'a renewal of a customer who has the discount still pays its affiliate once they are %s',
        async (how) => {
            const affiliate = await creator();
            await billing.handleWebhook(await renewal('order_before'));
            if (how === 'paused') await growth.updateAffiliate(affiliate.id, { active: false });
            else await growth.removeAffiliate(affiliate.id, operator);
            expect(endsAt()).toBeGreaterThan(0);
            expect((await billing.handleWebhook(await renewal('order_after'))).status).toBe(200);
            expect((await affiliatesNow())[0]!.stats).toMatchObject({
                orders: 2,
                earnings: { usd: { waiting: 400 } },
            });
        },
    );

    test('a deleted account: name and code go at Polar, nobody is offered the code, and a renewal pays the one above', async () => {
        const top = await creator();
        const { user } = await registered();
        const sessionTokenHash = await signedIn(user.id);
        const seller = await growth.createAffiliate(
            {
                name: 'Sella Vane',
                slug: 'sella',
                code: 'sella15',
                commissionBps: 1500,
                parentId: top.id,
            },
            operator,
        );
        await rawSql(
            `update affiliates set user_id = '${user.id}', origin = 'invited' where id = '${seller.id}'`,
        );
        await authRepository.deleteAccount({
            userId: user.id,
            credentialVersion: 1,
            sessionTokenHash,
        });
        const [discount] = polar.discounts.filter((d) => d.id === 'disc_sella15');
        // Until Polar has the neutral one, the old code is still redeemable there; not here.
        expect(discount!.code).toBe('SELLA15');
        expect(await growth.getOfferLanding('sella15', '192.0.2.1')).toBeNull();
        expect(await growth.getSignupInvite('sella15', '192.0.2.1')).toBe('unknown');
        expect(await growth.settleAffiliates()).toMatchObject({ ended: 1 });
        expect(discount).toMatchObject({
            name: 'Deleted affiliate',
            code: expect.stringMatching(/^GONE[A-Z0-9]{8}$/),
            ends_at: expect.any(String),
        });
        const { id: _, ...told } = discount!;
        expect(JSON.stringify(told)).not.toMatch(/sella/i);
        const renewed = await signedWebhook({
            type: 'order.paid',
            data: {
                id: 'order_after',
                discount_id: 'disc_sella15',
                net_amount: 1000,
                currency: 'usd',
                billing_reason: 'subscription_cycle',
                customer: { id: 'cus_old', external_id: 'not-an-account' },
            },
        });
        expect((await billing.handleWebhook(renewed)).status).toBe(200);
        // Nobody is left to pay their 15%; the 5% above stays with the one above.
        const { rows } = await rawSql(
            `select affiliate_id, commission_amount from affiliate_earnings where order_id = 'order_after'`,
        );
        expect(rows).toEqual([{ affiliate_id: top.id, commission_amount: 50 }]);
    });

    test('added below somebody: with the discount of the one at the top, and nothing asked of Polar where a rule is in the way', async () => {
        const top = await growth.createAffiliate({
            name: 'Top',
            slug: 'top',
            code: 'top',
            percentOff: 15,
            duration: 'repeating',
            durationMonths: 6,
            commissionBps: 3000,
        });
        const add = (code: string, parentId: string, commissionBps: number) =>
            growth.createAffiliate(
                { name: code, slug: code, code, commissionBps, parentId },
                operator,
            );
        const second = await add('second', top.id, 2000);
        expect(second).toMatchObject({
            level: 2,
            parentId: top.id,
            percentOff: 15,
            duration: 'repeating',
            durationMonths: 6,
        });
        // Changed for themselves; the third still has the top one's.
        await growth.updateAffiliate(second.id, { percentOff: 30 });
        const third = await add('third', second.id, 1000);
        expect(third).toMatchObject({ level: 3, percentOff: 15 });
        expect(polar.discounts.at(-1)).toMatchObject({
            code: 'THIRD',
            basis_points: 1500,
            duration_in_months: 6,
        });
        polar.calls = [];
        await expect(add('over', second.id, 2100)).rejects.toMatchObject({
            status: 409,
            message: expect.stringContaining('second gets 20%'),
        });
        await expect(add('deep', third.id, 500)).rejects.toMatchObject({ status: 409 });
        await expect(add('nowhere', randomUUID(), 500)).rejects.toMatchObject({ status: 409 });
        await expect(
            growth.createAffiliate({ name: 'No', slug: 'no', code: 'no', commissionBps: 500 }),
        ).rejects.toMatchObject({ status: 400 });
        expect(polar.calls).toEqual([]);
        expect(await affiliatesNow()).toHaveLength(3);
    });

    test('what is said of a new one’s discount is never dropped, and what isn’t is each the top one’s', async () => {
        const top = await growth.createAffiliate({
            name: 'Top',
            slug: 'top',
            code: 'top',
            percentOff: 50,
            duration: 'repeating',
            durationMonths: 6,
            commissionBps: 3000,
        });
        let made = 0;
        const add = async (
            offer: Partial<Pick<AffiliateInput, 'percentOff' | 'duration' | 'durationMonths'>>,
        ) => {
            made += 1;
            const code = `below${made}`;
            await growth.createAffiliate(
                { name: code, slug: code, code, commissionBps: 1000, parentId: top.id, ...offer },
                operator,
            );
            const { basis_points, duration, duration_in_months } = polar.discounts.at(-1)!;
            return [basis_points, duration, duration_in_months];
        };
        expect(await add({ percentOff: 5 })).toEqual([500, 'repeating', 6]);
        expect(await add({ duration: 'once' })).toEqual([5000, 'once', null]);
        expect(await add({ durationMonths: 2 })).toEqual([5000, 'repeating', 2]);
        polar.calls = [];
        // Months of its own, or none that count: the top's six belong to the top's duration.
        for (const offer of [
            { duration: 'repeating' as const },
            { percentOff: 5, duration: 'repeating' as const },
            { duration: 'forever' as const, durationMonths: 3 },
        ])
            await expect(add(offer), JSON.stringify(offer)).rejects.toMatchObject({ status: 400 });
        expect(polar.calls).toEqual([]);
    });

    test('added below somebody paused, a code is ended at Polar at once', async () => {
        const top = await creator();
        await growth.updateAffiliate(top.id, { active: false });
        const seller = await growth.createAffiliate(
            {
                name: 'Seller',
                slug: 'seller',
                code: 'seller',
                commissionBps: 1500,
                parentId: top.id,
            },
            operator,
        );
        expect(seller).toMatchObject({ live: false, codeSettled: true });
        expect(polar.discounts.map((d) => Boolean(d.ends_at))).toEqual([true, true]);
    });

    test.each([
        ['somebody used it', () => (polar.discounts[0]!.redemptions_count = 1)],
        ['Polar gives no answer', () => (polar.discountsFail = true)],
    ])('a code nobody here has a sale of stays with its affiliate where %s', async (_, happens) => {
        const affiliate = await creator();
        happens();
        expect(await growth.removeAffiliate(affiliate.id, operator)).toEqual({ removed: 'ended' });
        expect(polar.calls).not.toContain('discounts.delete:disc_creator25');
        // A month off for nothing came first; what the customer pays then is theirs.
        await billing.handleWebhook(await renewal('order_first_paid'));
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
    });

    test('an order of the tree isn’t held up while Polar makes the discount of somebody added to it', async () => {
        const top = await creator();
        let delivered: unknown = null;
        polar.beforeDiscountCreate = async () => {
            delivered = await within(renewal('order_during').then(billing.handleWebhook));
        };
        await growth.createAffiliate(
            {
                name: 'Seller',
                slug: 'seller',
                code: 'seller',
                commissionBps: 1500,
                parentId: top.id,
            },
            operator,
        );
        expect(delivered).toBe('done');
        expect((await affiliatesNow()).find(({ id }) => id === top.id)!.stats.orders).toBe(1);
    }, 60_000);

    test('Polar’s id for a new discount is logged before the save, and one whose save fails is deleted again', async () => {
        const top = await creator();
        const seen: unknown[] = [];
        const info = vi.spyOn(log, 'info').mockImplementation((...entry: unknown[]) => {
            seen.push(entry[0]);
        });
        const said = () => seen.filter((entry) => JSON.stringify(entry).includes('disc_seller'));
        const add = () =>
            growth.createAffiliate(
                {
                    name: 'Seller Name',
                    slug: 'seller',
                    code: 'seller',
                    commissionBps: 1500,
                    parentId: top.id,
                },
                operator,
            );
        try {
            // The save after Polar's yes fails: the log had the id by then.
            await rawSql(
                `create function no_discount() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$;
                 create trigger no_discount before update on affiliates for each row when (new.provider_discount_id = 'disc_seller') execute function no_discount()`,
            );
            await expect(add()).rejects.toThrow();
            expect(said()).toHaveLength(1);
            expect(JSON.stringify(said())).not.toMatch(/Seller Name|SELLER/);
            expect(polar.calls).toContain('discounts.delete:disc_seller');
            expect(polar.discounts.map((d) => d.code)).toEqual(['CREATOR25']);
        } finally {
            info.mockRestore();
            await rawSql(
                `drop trigger if exists no_discount on affiliates; drop function if exists no_discount()`,
            );
        }
        expect(await add()).toMatchObject({ code: 'SELLER' });
    });

    test('an order paid while Polar deletes the discount of somebody unused is recorded, and they stay', async () => {
        const affiliate = await creator();
        polar.beforeDiscountDelete = async () => {
            expect((await billing.handleWebhook(await renewal('order_late'))).status).toBe(200);
        };
        expect(await growth.removeAffiliate(affiliate.id, operator)).toEqual({ removed: 'ended' });
        expect((await affiliatesNow())[0]).toMatchObject({
            id: affiliate.id,
            endedAt: expect.any(String),
            stats: { orders: 1, earnings: { usd: { waiting: 200 } } },
        });
    });

    test('a checkout by someone who arrived through the affiliate carries its discount; others carry none', async () => {
        await creator();
        const fan = await createTestAccount();
        await growth.attributeNewAccount(fan.userId, 'CREATOR25');
        await billing.startCheckout({ id: fan.userId, name: 'Fan', email: fan.email }, PRO);
        expect(polar.checkouts.at(-1)).toMatchObject({
            discount_id: 'disc_creator25',
            allow_discount_codes: true,
        });
        const stranger = await createTestAccount();
        await billing.startCheckout(
            { id: stranger.userId, name: 'Stranger', email: stranger.email },
            PRO,
        );
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
        // A signed-in visitor who opened the creator's page carries the code too.
        const visitor = await createTestAccount();
        expect(await growth.rememberCoupon(visitor.userId, 'creator25')).toEqual({
            code: 'CREATOR25',
        });
        await billing.startCheckout(
            { id: visitor.userId, name: 'Visitor', email: visitor.email },
            PRO,
        );
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: 'disc_creator25' });
        // Once used, it is not applied again on its own.
        await billing
            .startCheckout({ id: visitor.userId, name: 'Visitor', email: visitor.email }, MAX)
            .catch(() => {});
        await expect(growth.rememberCoupon(visitor.userId, 'nope')).rejects.toThrow(
            'That code is not valid.',
        );
        // The discount is withdrawn with the affiliate.
        const [row] = await affiliatesNow();
        await growth.updateAffiliate(row!.id, { active: false });
        const late = await createTestAccount();
        await growth.attributeNewAccount(late.userId, 'CREATOR25');
        await billing.startCheckout({ id: late.userId, name: 'Late', email: late.email }, PRO);
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
    });

    test('a payment that restores a plan whose revoke never landed earns its commission once the job knows', async () => {
        await creator();
        const { userId } = await createTestAccount();
        await growth.attributeNewAccount(userId, 'creator25');
        const subscription = subscribe(userId, { id: 'sub_lapsed' });
        await billing.reconcileCustomer(userId);
        subscription.status = 'unpaid';
        await billing.reconcileCustomer(userId);
        polar.revokeTimesOut = true;
        await billing
            .startCheckout({ id: userId, name: 'Fan', email: 'x@hushos.test' }, MAX)
            .catch(() => {});
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a');
        const paidAt = new Date();
        await new Promise((resolve) => setTimeout(resolve, 20));
        const [then] = await affiliatesNow();
        await growth.updateAffiliate(then!.id, { commissionBps: 100 });
        await deliverPaid(userId, subscription, 'order_a', paidAt.toISOString());
        // Held back by the delivery: the job hasn't decided yet.
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
        await runQueued(0);
        const [row] = await affiliatesNow();
        expect(row!.stats.orders).toBe(1);
        // By the rate of when Polar says it was paid, not of its delivery or of this run.
        const { rows: earned } = await rawSql(
            `select rate_bps, order_paid_at from affiliate_earnings`,
        );
        expect(earned.map((one) => [one.rate_bps, new Date(one.order_paid_at)])).toEqual([
            [2000, paidAt],
        ]);
        expect(refundsMade()).toEqual([]);
    });

    test('a delivery made again fills in when a held-back order was paid, and never changes it', async () => {
        const { userId } = await createTestAccount();
        const subscription = subscribe(userId, { id: 'sub_lapsed' });
        await billing.reconcileCustomer(userId);
        subscription.status = 'unpaid';
        await billing.reconcileCustomer(userId);
        polar.revokeTimesOut = true;
        await billing
            .startCheckout({ id: userId, name: 'Fan', email: 'x@hushos.test' }, MAX)
            .catch(() => {});
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a');
        const told = async (timestamp?: string) => {
            await deliverPaid(userId, subscription, 'order_a', timestamp);
            return (await billingRepository.getPlanRefund('order_a'))?.orderPaidAt;
        };
        expect(await told()).toBeNull();
        const first = new Date('2026-12-01T10:00:00Z');
        expect(await told(first.toISOString())).toEqual(first);
        expect(await told('2026-12-02T10:00:00Z')).toEqual(first);
    });

    /* A kept payment noted on a lapsed ending, then its owner joins a family (the review's probe). */
    async function keptThenFamily() {
        await creator();
        const { userId } = await createTestAccount();
        await growth.attributeNewAccount(userId, 'creator25');
        const subscription = subscribe(userId, { id: 'sub_lapsed' });
        await billing.reconcileCustomer(userId);
        subscription.status = 'unpaid';
        await billing.reconcileCustomer(userId);
        polar.revokeTimesOut = true;
        await billing
            .startCheckout({ id: userId, name: 'Fan', email: 'x@hushos.test' }, MAX)
            .catch(() => {});
        // Paid in the portal; the delivery arrives and is noted on the lapsed ending.
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a', subscription.current_period_start);
        await deliverPaid(userId, subscription, 'order_a');
        // Joins a family before the queued job runs.
        const { groupId } = await familyOnPlan();
        await setTestMember({ groupId, userId, state: 'active' });
        await billing.reconcileCustomer(userId);
        endingJobs.length = 0;
        expect(await billing.queuePlanEnding(userId)).toBe(true);
        return { userId, groupId };
    }

    test('a kept payment the family ending then partly refunds still earns its commission, under the family’s key', async () => {
        const { groupId } = await keptThenFamily();
        await runQueued(0);
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_lapsed']);
        expect(refundsMade()).toEqual([['order_a', 966]]);
        expect(polar.refunds[0]?.metadata).toEqual({
            hushos_refund: expect.stringContaining(`:${groupId}:`),
        });
        expect(await billingRepository.getPlanRefund('order_a')).toMatchObject({
            status: 'succeeded',
            rewardsPending: false,
        });
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
    });

    test('rewards that can’t be granted never hold back the refresh of a plan just ended for a family', async () => {
        const { userId } = await keptThenFamily();
        // Polar's orders become unreadable once the family's refund is made.
        polar.afterRefundCreate = async () => {
            polar.ordersFail = true;
        };
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(billing.endPersonalPlans(endingJobs[0]!)).rejects.toThrow(
                'A kept payment’s rewards have not been granted yet.',
            );
        } finally {
            warn.mockRestore();
        }
        // The plan's end is in the mirror already: no second allowance meanwhile.
        expect(await billingRepository.listUnendedSubscriptionIds(userId)).toEqual([]);
        expect((await billingRepository.getPlanRefund('order_a'))?.rewardsPending).toBe(true);
        polar.ordersFail = false;
        await billing.endPersonalPlans(endingJobs[0]!);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
    });

    test('a late delivery of an order paid before HushOS revoked its plan still earns its commission', async () => {
        await creator();
        const { userId } = await createTestAccount();
        await growth.attributeNewAccount(userId, 'creator25');
        const subscription = subscribe(userId, { id: 'sub_lapsed' });
        await billing.reconcileCustomer(userId);
        addPaidOrder(subscription, 'order_used', subscription.current_period_start);
        subscription.status = 'paused';
        await billing.reconcileCustomer(userId);
        await billing.startCheckout({ id: userId, name: 'Fan', email: 'x@hushos.test' }, MAX);
        await deliverPaid(userId, subscription, 'order_used');
        expect(endingJobs).toEqual([]);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
    });

    test('a kept payment’s commission is granted by a later run when granting fails', async () => {
        await creator();
        const { userId } = await createTestAccount();
        await growth.attributeNewAccount(userId, 'creator25');
        const subscription = subscribe(userId, { id: 'sub_lapsed' });
        await billing.reconcileCustomer(userId);
        subscription.status = 'unpaid';
        await billing.reconcileCustomer(userId);
        polar.revokeTimesOut = true;
        await billing
            .startCheckout({ id: userId, name: 'Fan', email: 'x@hushos.test' }, MAX)
            .catch(() => {});
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a');
        await deliverPaid(userId, subscription, 'order_a');
        // The run drops the ending, then can't read the orders to grant the reward.
        const [job] = endingJobs;
        polar.ordersFail = true;
        await expect(billing.endPersonalPlans(job!)).rejects.toBeTruthy();
        polar.ordersFail = false;
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
        expect((await billingRepository.getPlanRefund('order_a'))?.rewardsPending).toBe(true);
        // The daily reconcile finds it and a later run grants it, once.
        await rawSql(
            `update personal_plan_refunds set created_at = '2026-12-01T10:00:00Z' where order_id = 'order_a'`,
        );
        const before = endingJobs.length;
        await billing.reconcilePlanEndings();
        await runQueued(before);
        await runQueued(before);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
        // As paid when the payment was heard of, not when this run got to it.
        const { rows: earned } = await rawSql(`select order_paid_at from affiliate_earnings`);
        expect(earned.map((row) => new Date(row.order_paid_at))).toEqual([
            new Date('2026-12-01T10:00:00Z'),
        ]);
        expect((await billingRepository.getPlanRefund('order_a'))?.rewardsPending).toBe(false);
        expect(refundsMade()).toEqual([]);
    });

    test('a payment refunded because its plan was revoked earns no commission', async () => {
        await creator();
        const { userId } = await createTestAccount();
        await growth.attributeNewAccount(userId, 'creator25');
        const subscription = subscribe(userId, { id: 'sub_lapsed' });
        await billing.reconcileCustomer(userId);
        subscription.status = 'unpaid';
        await billing.reconcileCustomer(userId);
        await billing.startCheckout({ id: userId, name: 'Fan', email: 'x@hushos.test' }, MAX);
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(userId, subscription, 'order_late');
        const [row] = await affiliatesNow();
        expect(row!.stats.orders).toBe(0);
        expect(row!.stats.earnings).toEqual({});
    });

    test('a paid order pays the commission once, however often Polar reports it', async () => {
        const affiliate = await creator();
        const fan = await createTestAccount();
        await growth.attributeNewAccount(fan.userId, 'creator25');
        const order = {
            id: 'order_9',
            discount_id: 'disc_creator25',
            net_amount: 750,
            currency: 'usd',
            billing_reason: 'subscription_create',
            customer: { id: 'cus_fan', external_id: fan.userId },
        };
        const first = await signedWebhook({ type: 'order.paid', data: order });
        expect((await billing.handleWebhook(first.clone())).status).toBe(200);
        expect((await billing.handleWebhook(first)).status).toBe(200);
        // The same order under a fresh delivery id is still the same order.
        const again = await signedWebhook({ type: 'order.paid', data: order });
        expect((await billing.handleWebhook(again)).status).toBe(200);
        const [row] = await affiliatesNow();
        expect(row!.id).toBe(affiliate.id);
        expect(row!.stats).toMatchObject({
            signups: 1,
            orders: 1,
            earnings: { usd: { waiting: 150, ready: 0, paid: 0 } },
        });
        await rawSql(`update affiliate_earnings set paid_at = now()`);
        // An order without the discount still pays, through the sign-up attribution.
        const renewal = await signedWebhook({
            type: 'order.paid',
            data: {
                ...order,
                id: 'order_10',
                discount_id: null,
                billing_reason: 'subscription_cycle',
            },
        });
        await billing.handleWebhook(renewal);
        const [after] = await affiliatesNow();
        expect(after!.stats.earnings).toMatchObject({ usd: { waiting: 150, paid: 150 } });
    });
});

describe('offers made at Polar', () => {
    test('an offer limited to personal plans isn’t carried to a family checkout, which Polar would refuse', async () => {
        polar.discounts.push({
            code: 'SOLO10',
            basis_points: 1000,
            duration: 'once',
            name: 'Solo',
            products: [{ id: PRO }],
        });
        const fan = await createTestAccount();
        await growthRepository.rememberCoupon(fan.userId, 'SOLO10');
        const { groupId } = await createTestFamily({ organizerId: fan.userId, pooled: true });
        await billing.startGroupCheckout(userOf(fan, 'Fan'), groupId, { productId: PRO_FAMILY });
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
        // The same code still rides to a personal checkout of the plan it covers.
        const solo = await createTestAccount();
        await growthRepository.rememberCoupon(solo.userId, 'SOLO10');
        await billing.startCheckout({ id: solo.userId, name: 'Solo', email: solo.email }, PRO);
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: 'disc_solo10' });
    });

    test('sign-up promises an offer only where the plan picked gets it at checkout', async () => {
        polar.discounts.push({
            code: 'SOLO10',
            basis_points: 1000,
            duration: 'once',
            name: 'Solo',
            products: [{ id: PRO }],
        });
        const terms = { type: 'percentage', percentOff: 10, duration: 'once' };
        const said = (plan?: string) => growth.getSignupInvite('solo10', '192.0.2.1', plan);
        expect(await said(PRO)).toMatchObject({ name: 'Solo', coversPlan: true, terms });
        expect(await said()).toMatchObject({ name: 'Solo', coversPlan: true, terms });
        // The code goes along all the same: it may be used for another plan later.
        expect(await said(PRO_FAMILY)).toEqual({
            kind: 'offer',
            code: 'SOLO10',
            name: 'Solo',
            coversPlan: false,
            terms: null,
        });
    });

    test('while Polar doesn’t answer, a code at sign-up isn’t called unknown, and counts once it does', async () => {
        polar.discounts.push({ code: 'LATE10', basis_points: 1000, duration: 'once' });
        polar.discountsFail = true;
        expect(await growth.getSignupInvite('LATE10', '192.0.2.1')).toBe('busy');
        // The offer page and the checkout go without, as before.
        expect(await growth.getOfferLanding('LATE10', '192.0.2.1')).toBeNull();
        const fan = await createTestAccount();
        await growthRepository.rememberCoupon(fan.userId, 'LATE10');
        await billing.startCheckout({ id: fan.userId, name: 'Fan', email: fan.email }, PRO);
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
        polar.discountsFail = false;
        expect(await growth.getSignupInvite('LATE10', '192.0.2.1')).toMatchObject({
            code: 'LATE10',
        });
        expect(await growth.getSignupInvite('NOSUCH10', '192.0.2.1')).toBe('unknown');
    });

    test('a long search for a code ends in time for the checkout, which goes on without it', async () => {
        const fan = await createTestAccount();
        await growthRepository.rememberCoupon(fan.userId, 'LONG10');
        // On the last of ten pages.
        for (let n = 0; n < 900; n++)
            polar.discounts.push({ code: `LONG10X${n}`, duration: 'once', basis_points: 1000 });
        polar.discounts.push({ code: 'LONG10', duration: 'once', basis_points: 1000 });
        const checkout = () =>
            billing.startCheckout({ id: fan.userId, name: 'Fan', email: fan.email }, PRO);
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            polar.slowDiscountsMs = 4_000;
            const from = Date.now();
            expect(await checkout()).toEqual({ url: 'https://polar.test/checkout' });
            expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
            expect(Date.now() - from).toBeLessThan(20_000);
            // Found where Polar is no slower than it was allowed to be with one page.
            polar.slowDiscountsMs = 1_400;
            await growthRepository.rememberCoupon(fan.userId, 'LONG10');
            await checkout();
            expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: 'disc_long10' });
        } finally {
            vi.useRealTimers();
        }
    });

    test('a code the operator made at Polar has a page and rides to checkout without an affiliate', async () => {
        polar.discounts.push({
            code: 'LAUNCH20',
            basis_points: 2000,
            duration: 'repeating',
            duration_in_months: 3,
            name: 'Launch week',
            ends_at: new Date(Date.now() + 7 * DAY).toISOString(),
            products: [{ id: PRO }],
        });
        const landing = await growth.getOfferLanding('launch20', '192.0.2.1');
        expect(landing).toMatchObject({
            kind: 'code',
            name: 'Launch week',
            code: 'LAUNCH20',
            terms: { type: 'percentage', percentOff: 20, duration: 'repeating', durationMonths: 3 },
            productIds: [PRO],
        });
        expect(landing?.endsAt).not.toBeNull();
        // A visitor who signs up from the page: the code rides in their sign-up intent,
        // no referral is recorded for it, and yet the checkout carries the discount.
        const fan = await createTestAccount();
        await growthRepository.rememberCoupon(fan.userId, 'LAUNCH20');
        await growth.attributeNewAccount(fan.userId, 'LAUNCH20');
        expect(await growthRepository.pendingReferralCode(fan.userId)).toBe('LAUNCH20');
        await billing.startCheckout({ id: fan.userId, name: 'Fan', email: fan.email }, PRO);
        expect(polar.checkouts.at(-1)).toMatchObject({
            discount_id: 'disc_launch20',
            allow_discount_codes: true,
        });
        // A signed-in visitor keeps it the same way, whatever the case they typed.
        const visitor = await createTestAccount();
        expect(await growth.rememberCoupon(visitor.userId, 'Launch20')).toEqual({
            code: 'LAUNCH20',
        });
        await billing.startCheckout(
            { id: visitor.userId, name: 'Visitor', email: visitor.email },
            PRO,
        );
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: 'disc_launch20' });
    });

    test('a fixed amount is shown in its currency; an ended or spent code has no page and no discount', async () => {
        polar.discounts.push(
            { code: 'FIVER', amount: 500, currency: 'usd', duration: 'once', name: 'Five off' },
            {
                code: 'OLD10',
                basis_points: 1000,
                duration: 'forever',
                ends_at: new Date(Date.now() - DAY).toISOString(),
            },
            {
                code: 'SPENT',
                basis_points: 1000,
                duration: 'forever',
                max_redemptions: 5,
                redemptions_count: 5,
            },
            {
                code: 'SOON',
                basis_points: 1000,
                duration: 'forever',
                starts_at: new Date(Date.now() + DAY).toISOString(),
            },
        );
        expect((await growth.getOfferLanding('fiver', '192.0.2.1'))?.terms).toEqual({
            type: 'fixed',
            amount: 500,
            currency: 'usd',
            duration: 'once',
            durationMonths: null,
        });
        for (const code of ['OLD10', 'SPENT', 'SOON']) {
            expect(await growth.getOfferLanding(code, '192.0.2.1')).toBeNull();
            const person = await createTestAccount();
            await expect(growth.rememberCoupon(person.userId, code)).rejects.toThrow(
                'That code is not valid.',
            );
            // Even a code already sitting in the intent carries nothing once it is dead.
            await growthRepository.rememberCoupon(person.userId, code);
            await growth.attributeNewAccount(person.userId, code);
            await billing.startCheckout(
                { id: person.userId, name: 'Person', email: person.email },
                PRO,
            );
            expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
        }
    });
});

describe('referrals', () => {
    test('a friend’s invite with a family tier: the family’s first paid order earns the inviter the paid bonus', async () => {
        const inviter = await createTestAccount();
        const { code } = await growth.getReferralSummary(inviter.userId);
        const joiner = await createTestAccount();
        await growth.attributeNewAccount(joiner.userId, code);
        await rawSql(
            `insert into account_intents (user_id, plan_product_id, referral_code, source) values ('${joiner.userId}', '${PRO_FAMILY}', '${code}', 'referral')`,
        );
        const { groupId } = await createTestFamily({ organizerId: joiner.userId, pooled: true });
        await billing.startGroupCheckout(userOf(joiner, 'Joiner'), groupId, {
            productId: PRO_FAMILY,
        });
        // A friend's code is storage, not money: no discount at Polar, and the intent is used.
        expect(polar.checkouts.at(-1)).toMatchObject({ discount_id: null });
        expect(await billingRepository.getPendingIntent(joiner.userId)).toBeNull();
        const before = BigInt(
            (await authRepository.getStorageAllowance(inviter.userId))!.quotaBytes,
        );
        await billing.handleWebhook(
            await signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_fam_ref',
                    net_amount: 2000,
                    currency: 'usd',
                    billing_reason: 'subscription_create',
                    customer: { id: `cus_${groupId}`, external_id: `group:${groupId}` },
                },
            }),
        );
        expect(BigInt((await authRepository.getStorageAllowance(inviter.userId))!.quotaBytes)).toBe(
            before + 5n * GIB,
        );
        expect((await growth.getReferralSummary(inviter.userId)).paid).toMatchObject({ count: 1 });
    });

    test('a family order that lands after another member took over the checkout earns for the payer who bought it', async () => {
        const [inviterA, inviterB] = [await createTestAccount(), await createTestAccount()];
        const [a, b] = [await createTestAccount(), await createTestAccount()];
        await growth.attributeNewAccount(
            a.userId,
            (await growth.getReferralSummary(inviterA.userId)).code,
        );
        await growth.attributeNewAccount(
            b.userId,
            (await growth.getReferralSummary(inviterB.userId)).code,
        );
        const { groupId } = await createTestFamily({
            organizerId: a.userId,
            members: [{ userId: b.userId, roles: ['billing'] }],
            pooled: true,
        });
        await billing.startGroupCheckout(userOf(a, 'Ana'), groupId, { productId: PRO_FAMILY });
        const bought = polar.checkouts.at(-1)!;
        expect(bought.metadata).toMatchObject({ hushos_group_id: groupId, hushos_payer: a.userId });
        // One plan per family: B waits while A's checkout can be paid. A pays it at the end of its
        // session; its claim runs out, and B starts a checkout before A's order is delivered.
        await expect(
            billing.startGroupCheckout(userOf(b, 'Ben'), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
        await rawSql(
            `update group_checkouts set until = now() - interval '1 second' where group_id = '${groupId}'`,
        );
        await billing.startGroupCheckout(userOf(b, 'Ben'), groupId, { productId: PRO_FAMILY });
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(b.userId);
        // A's order, carrying what A's checkout recorded, as Polar copies it to the plan's orders.
        await billing.handleWebhook(
            await signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_fam_late',
                    net_amount: 2000,
                    currency: 'usd',
                    billing_reason: 'subscription_create',
                    customer: { id: `cus_${groupId}`, external_id: `group:${groupId}` },
                    metadata: bought.metadata,
                },
            }),
        );
        expect((await growth.getReferralSummary(inviterA.userId)).paid).toMatchObject({ count: 1 });
        expect((await growth.getReferralSummary(inviterB.userId)).paid).toMatchObject({ count: 0 });
    });

    test('a family order that lands after its payer deleted their account: the commission is recorded unnamed, and nobody else is rewarded', async () => {
        const affiliate = await growth.createAffiliate({
            name: 'Late creator',
            slug: 'late-creator',
            code: 'late25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
        const [inviterA, inviterB] = [await createTestAccount(), await createTestAccount()];
        const [a, b] = [await createTestAccount(), await createTestAccount()];
        await growth.attributeNewAccount(
            a.userId,
            (await growth.getReferralSummary(inviterA.userId)).code,
        );
        await growth.attributeNewAccount(
            b.userId,
            (await growth.getReferralSummary(inviterB.userId)).code,
        );
        const { groupId } = await createTestFamily({
            organizerId: a.userId,
            members: [{ userId: b.userId, roles: ['billing'] }],
            pooled: true,
        });
        await billing.startGroupCheckout(userOf(a, 'Ana'), groupId, { productId: PRO_FAMILY });
        const bought = polar.checkouts.at(-1)!;
        // A's checkout, paid at the end of its session; its claim runs out and B takes over.
        await rawSql(
            `update group_checkouts set until = now() - interval '1 second' where group_id = '${groupId}'`,
        );
        await billing.startGroupCheckout(userOf(b, 'Ben'), groupId, { productId: PRO_FAMILY });
        // A leaves the family and deletes their account before A's order is delivered.
        await rawSql(`delete from group_memberships where user_id = '${a.userId}'`);
        await rawSql(`delete from users where id = '${a.userId}'`);
        // Delivered without failing (a failure here is retried by Polar for ever).
        await billing.handleWebhook(
            await signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_fam_gone',
                    discount_id: affiliate.providerDiscountId,
                    net_amount: 2000,
                    currency: 'usd',
                    billing_reason: 'subscription_create',
                    customer: { id: `cus_${groupId}`, external_id: `group:${groupId}` },
                    metadata: bought.metadata,
                },
            }),
        );
        const [earning] = (
            await rawSql(
                `select user_id, commission_amount from affiliate_earnings where order_id = 'order_fam_gone'`,
            )
        ).rows as { user_id: string | null; commission_amount: number }[];
        expect(earning).toEqual({ user_id: null, commission_amount: 400 });
        expect((await growth.getReferralSummary(inviterB.userId)).paid).toMatchObject({ count: 0 });
    });

    test('sign-up says “both” exactly while the inviter gets the bonus too', async () => {
        const quotaOf = async (userId: string) =>
            BigInt((await authRepository.getStorageAllowance(userId))!.quotaBytes);
        const inviter = await createTestAccount();
        const { code } = await growth.getReferralSummary(inviter.userId);
        const said: boolean[] = [];
        // 5 GB is the most sign-ups earn, a GB each: the sixth friend is the first past it.
        for (let friend = 0; friend < 6; friend++) {
            const invite = await growth.getSignupInvite(code, '192.0.2.1');
            if (typeof invite === 'string' || invite.kind !== 'friend')
                throw new Error('No invite.');
            const joiner = await createTestAccount();
            const before = await quotaOf(inviter.userId);
            const own = await quotaOf(joiner.userId);
            await growth.attributeNewAccount(joiner.userId, code);
            const bonus = BigInt(invite.bonusBytes);
            expect(await quotaOf(joiner.userId)).toBe(own + bonus);
            expect(await quotaOf(inviter.userId)).toBe(before + (invite.both ? bonus : 0n));
            said.push(invite.both);
        }
        expect(said).toEqual([true, true, true, true, true, false]);
    });

    test('an invite gives both people storage, and a code that resolves to nobody gives nothing', async () => {
        const inviter = await createTestAccount();
        const summary = await growth.getReferralSummary(inviter.userId);
        expect(summary.url).toBe(`http://localhost:5173/r/${summary.code}`);
        const joiner = await createTestAccount();
        await growth.attributeNewAccount(joiner.userId, summary.code);
        expect((await authRepository.getStorageAllowance(inviter.userId))?.quotaBytes).toBe(
            (2n * GIB).toString(),
        );
        expect((await authRepository.getStorageAllowance(joiner.userId))?.quotaBytes).toBe(
            (2n * GIB).toString(),
        );
        expect(await growth.getReferralSummary(inviter.userId)).toMatchObject({
            joined: 1,
            signup: { count: 1, bytes: GIB.toString(), capBytes: (5n * GIB).toString() },
            paid: { count: 0, bytes: '0', bonusBytes: (5n * GIB).toString() },
        });
        // The person they invited pays for a plan: the inviter earns the paid bonus, once.
        const order = {
            id: 'order_ref_1',
            net_amount: 1000,
            currency: 'usd',
            billing_reason: 'subscription_create',
            customer: { id: 'cus_joiner', external_id: joiner.userId },
        };
        const plan = subscribe(joiner.userId, { id: 'sub_ref' });
        await billing.handleWebhook(await signedWebhook({ type: 'order.paid', data: order }));
        await billing.handleWebhook(
            await signedWebhook({
                type: 'order.paid',
                data: { ...order, id: 'order_ref_2', billing_reason: 'subscription_cycle' },
            }),
        );
        expect((await authRepository.getStorageAllowance(inviter.userId))?.quotaBytes).toBe(
            (7n * GIB).toString(),
        );
        expect((await growth.getReferralSummary(inviter.userId)).paid).toMatchObject({
            count: 1,
            bytes: (5n * GIB).toString(),
        });
        const quotaOf = async (userId: string) =>
            BigInt((await authRepository.getStorageAllowance(userId))!.quotaBytes);
        const planChanged = async (type: string) =>
            billing.handleWebhook(
                await signedWebhook({ type, data: { id: plan.id, customer: order.customer } }),
            );
        await planChanged('subscription.active');
        expect(await quotaOf(joiner.userId)).toBe(502n * GIB);
        // The plan ends: the friend loses it, and what it earned the inviter stays.
        plan.status = 'canceled';
        plan.ended_at = new Date().toISOString();
        await planChanged('subscription.revoked');
        expect(await quotaOf(joiner.userId)).toBe(2n * GIB);
        expect(await quotaOf(inviter.userId)).toBe(7n * GIB);
        // Paying again earns no second bonus.
        await billing.handleWebhook(
            await signedWebhook({ type: 'order.paid', data: { ...order, id: 'order_ref_3' } }),
        );
        expect(await quotaOf(inviter.userId)).toBe(7n * GIB);
        expect((await growth.getReferralLanding(summary.code))?.inviter).toBe('Test');
        expect(await growth.getReferralLanding('zzzzzzzz')).toBeNull();
        const nobody = await createTestAccount();
        await growth.attributeNewAccount(nobody.userId, 'zzzzzzzz');
        expect((await authRepository.getStorageAllowance(nobody.userId))?.quotaBytes).toBe(
            GIB.toString(),
        );
    });
});

/* ------------------------------------------------------------------------- */
/* Families                                                                   */
/* ------------------------------------------------------------------------- */

/* The priced summary a payer or `billing` holder gets; anything else fails the test. */
async function priced(pending: ReturnType<typeof billing.getGroupBilling>) {
    const summary = await pending;
    if (summary.view !== 'manage')
        throw new Error(`Expected the priced summary, got ${summary.view}.`);
    return summary;
}

const userOf = (account: { userId: string; email: string }, name = 'Test') => ({
    id: account.userId,
    name,
    email: account.email,
});

/* The subscription Polar puts on the family's team customer once its checkout completes. */
function familySubscription(
    groupId: string,
    subscription: Partial<FakeSubscription> = {},
    checkout: 'paid' | 'pending' = 'paid',
) {
    const customer = polar.customers.get(`group:${groupId}`);
    if (!customer) throw new Error('No team customer for this family.');
    const full: FakeSubscription = {
        id: `sub_${groupId.slice(0, 8)}`,
        status: 'active',
        product_id: FAMILY,
        recurring_interval: 'month',
        amount: 1500,
        currency: 'usd',
        current_period_start: new Date(Date.now() - DAY).toISOString(),
        current_period_end: new Date(Date.now() + 29 * DAY).toISOString(),
        cancel_at_period_end: false,
        ended_at: null,
        units: 6,
        pending_update: null,
        created_at: new Date(Date.now() - 60 * DAY).toISOString(),
        ...subscription,
    };
    customer.subscriptions = customer.subscriptions.filter((s) => s.id !== full.id).concat(full);
    polar.subscriptions.set(full.id, full);
    // Its checkout's order, paid (or still waiting for the bank).
    if (!polar.checkoutOrders.some((order) => order.subscription_id === full.id))
        polar.checkoutOrders.push({
            id: `order_create_${full.id}`,
            subscription_id: full.id,
            status: checkout,
            due_amount: checkout === 'paid' ? 0 : 1000,
            // Long before anything a test does to the plan.
            created_at: new Date(Date.now() - 60 * DAY).toISOString(),
            product_id: full.product_id,
            billing_reason: 'subscription_create',
        });
    return full;
}

/* A renewal Polar billed, and was paid for, on `product`: a `subscription_cycle` order. */
function renew(subscription: FakeSubscription, product: string, status = 'paid') {
    subscription.product_id = product;
    subscription.pending_update = null;
    subscription.current_period_start = new Date().toISOString();
    subscription.current_period_end = new Date(Date.now() + 30 * DAY).toISOString();
    polar.orders.push({
        id: `order_cycle_${polar.orders.length + 1}`,
        subscription_id: subscription.id,
        status,
        due_amount: status === 'paid' ? 0 : 1000,
        created_at: new Date().toISOString(),
        product_id: product,
        billing_reason: 'subscription_cycle',
    });
}

/*
 * A family on a plan, the way it gets there: the organizer (who holds
 * `billing`) checks out, Polar completes it on the team customer, and a
 * delivery for that customer is reconciled. `members` more people are active.
 */
async function familyOnPlan(
    options: { units?: number; members?: number; product?: string; currency?: string } = {},
) {
    const organizer = await createTestAccount();
    const others = [];
    for (let index = 0; index < (options.members ?? 0); index++)
        others.push(await createTestAccount());
    const { groupId, areaIds } = await createTestFamily({
        organizerId: organizer.userId,
        members: others.map((other) => ({ userId: other.userId, roles: ['members'] })),
        pooled: true,
    });
    const payer = userOf(organizer, 'Payer');
    const product = options.product ?? FAMILY;
    // A family on the single plan bought it before the tiers were on sale, and it can't be
    // bought beside them now: the team customer is made by a checkout on a tier, and the
    // subscription below is on `product`, as such a family has it.
    await billing.startGroupCheckout(payer, groupId, {
        productId: product === FAMILY ? PRO_FAMILY : product,
    });
    const units = options.units ?? (product === FAMILY ? 6 : 4);
    const currency = options.currency ?? 'usd';
    const subscription = familySubscription(groupId, {
        units,
        product_id: product,
        currency,
        // The single plan's tests read its list amount; a tier's is what Polar would bill.
        amount: product === FAMILY ? 1500 : planAmount(product, units, currency),
    });
    const delivery = await signedWebhook({
        type: 'customer.state_changed',
        data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
    });
    expect((await billing.handleWebhook(delivery)).status).toBe(200);
    polar.calls = [];
    return { payer, groupId, areaIds, subscription, others };
}

const raises = () => polar.calls.filter((call) => call.includes('"proration_behavior":"invoice"'));

/*
 * An operator edits the family product so the catalogue drops it (no
 * `included_members`), past the catalogue's one-minute cache. Afterwards the
 * product is put back and the cache refreshed at a later clock, so the tests
 * after see the real catalogue again.
 */
let catalogueClock = 0;
async function withFamilyProductEdited(run: () => Promise<void>) {
    const family = polar.products.find((candidate) => candidate.id === FAMILY)!;
    const metadata = { ...family.metadata };
    const clock = vi.spyOn(Date, 'now');
    // Each edit runs later than the last refresh, so the cache always expires for it.
    catalogueClock += 10 * 60_000;
    try {
        delete (family.metadata as Record<string, string>).included_members;
        clock.mockReturnValue(new Date().getTime() + catalogueClock);
        await run();
    } finally {
        family.metadata = metadata;
        clock.mockReturnValue(new Date().getTime() + catalogueClock + 5 * 60_000);
        await billing.listCatalogue();
        clock.mockRestore();
    }
}
const seatLimit = async (groupId: string) =>
    (await groupsRepository.getGroupRow(groupId))?.seatLimit ?? null;

describe('family catalogue', () => {
    test('family plans are read from decimal strings and never offered as personal plans', async () => {
        expect((await billing.listCatalogue()).plans.map((plan) => plan.name)).toEqual([
            'Pro (monthly)',
            'Max (yearly)',
        ]);
        const { payer, groupId } = await familyOnPlan();
        const summary = await priced(billing.getGroupBilling(payer, groupId));
        // The mismatched, off-bound, low-minimum, fractional and per-member products are dropped whole.
        expect(summary.plans.find((plan) => plan.id === FAMILY)).toEqual({
            id: FAMILY,
            name: 'Family (monthly)',
            description: null,
            interval: 'month',
            tier: null,
            recommended: false,
            prices: {
                usd: { base: 1500, perMember: 200 },
                eur: { base: 1500, perMember: 200 },
            },
            includedMembers: 6,
            maxMembers: 20,
            quotaBytes: FAMILY_POOL.toString(),
        });
        expect(summary.plans.map((plan) => plan.id)).toEqual([
            PLUS,
            FAMILY,
            PRO_FAMILY,
            PRO_YEARLY,
            MAX_FAMILY,
        ]);
    });

    test('an archived tier is read for those on it but never offered', async () => {
        const plus = polar.products.find((candidate) => candidate.id === PLUS)!;
        const clock = vi.spyOn(Date, 'now');
        catalogueClock += 10 * 60_000;
        try {
            plus.is_archived = true;
            clock.mockReturnValue(new Date().getTime() + catalogueClock);
            expect((await billing.listCatalogue()).families.map((plan) => plan.id)).not.toContain(
                PLUS,
            );
            const { payer, groupId } = await familyOnPlan({ product: PRO_FAMILY });
            const summary = await priced(billing.getGroupBilling(payer, groupId));
            expect(summary.plans.map((plan) => plan.id)).not.toContain(PLUS);
            await expect(billing.changeGroupPlan(payer, groupId, PLUS)).rejects.toMatchObject({
                status: 404,
            });
            expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual(
                [],
            );
        } finally {
            plus.is_archived = false;
            clock.mockReturnValue(new Date().getTime() + catalogueClock + 5 * 60_000);
            await billing.listCatalogue();
            clock.mockRestore();
        }
    });

    test('a unit amount parses only as whole minor units', () => {
        expect(billing.parseMinorUnits('200')).toBe(200);
        expect(billing.parseMinorUnits('200.000000000000')).toBe(200);
        expect(billing.parseMinorUnits('0')).toBe(0);
        expect(billing.parseMinorUnits('200.5')).toBeNull();
        expect(billing.parseMinorUnits('-200')).toBeNull();
        expect(billing.parseMinorUnits('2e2')).toBeNull();
        expect(billing.parseMinorUnits('')).toBeNull();
    });
});

describe('family quotes', () => {
    const start = new Date('2026-10-17T04:32:15Z');
    const month = new Date('2026-11-17T04:32:15Z');
    const year = new Date('2027-10-17T04:32:15Z');

    test('a raise is prorated by the second and truncated, as Polar charged it', () => {
        // Spike E3 with 4242: 200 a member, 0.99994 of the month left, charged 199.
        const monthLeft = 0.99994 * (month.getTime() - start.getTime());
        expect(
            billing.quoteUnitsChange({
                perMember: 200,
                includedMembers: 6,
                fromUnits: 6,
                toUnits: 7,
                periodStart: start,
                periodEnd: month,
                now: new Date(month.getTime() - monthLeft),
            }),
        ).toBe(199);
        // Spike E4: 2000 a member a year, 0.999994 of it left, charged 1999.
        const yearLeft = 0.999994 * (year.getTime() - start.getTime());
        expect(
            billing.quoteUnitsChange({
                perMember: 2000,
                includedMembers: 6,
                fromUnits: 6,
                toUnits: 7,
                periodStart: start,
                periodEnd: year,
                now: new Date(year.getTime() - yearLeft),
            }),
        ).toBe(1999);
    });

    test('included places are free, a cut costs nothing now, and the period bounds the charge', () => {
        const quote = (fromUnits: number, toUnits: number, now: Date) =>
            billing.quoteUnitsChange({
                perMember: 200,
                includedMembers: 6,
                fromUnits,
                toUnits,
                periodStart: start,
                periodEnd: month,
                now,
            });
        expect(quote(4, 6, start)).toBe(0);
        // From five to eight: only the two places past the included six are charged.
        expect(quote(5, 8, start)).toBe(400);
        expect(quote(8, 7, start)).toBe(0);
        expect(quote(6, 7, month)).toBe(0);
        expect(quote(6, 7, new Date(start.getTime() - DAY))).toBe(200);
        // Half the period left: 300 of 600, and a third: 66.66 floors to 66.
        expect(quote(6, 9, new Date((start.getTime() + month.getTime()) / 2))).toBe(300);
        expect(
            quote(6, 7, new Date(month.getTime() - (month.getTime() - start.getTime()) / 3)),
        ).toBe(66);
    });
});

describe('tier quotes', () => {
    const start = new Date('2026-10-17T04:32:15Z');
    const end = new Date('2026-11-17T04:32:15Z');
    const at = (share: number) =>
        new Date(end.getTime() - share * (end.getTime() - start.getTime()));
    const pro = { base: 2000, perMember: 150, includedMembers: 4 };
    const max = { base: 3000, perMember: 150, includedMembers: 4 };
    const quote = (from: typeof pro, to: typeof pro, units: number, now: Date) =>
        billing.quoteTierChange({ from, to, units, periodStart: start, periodEnd: end, now });

    test('an upgrade charges the difference for the time left, each line rounded to the cent', () => {
        expect(quote(pro, max, 4, start)).toBe(1000);
        expect(quote(pro, max, 7, at(0.5))).toBe(500);
        // Spike 8, T2: 0.98961 of the period left was 2969 charged less 1979 credited, 990.
        expect(quote(pro, max, 4, at(0.98961))).toBe(990);
        // Two thirds: 2000 charged less 1333.33 credited, rounded to 1333: 667, not 666.
        expect(quote(pro, max, 4, at(2 / 3))).toBe(667);
        // A third: 1000 less 666.67, rounded to 667: 333.
        expect(quote(pro, max, 4, at(1 / 3))).toBe(333);
        // Places carry over at the same per-member rate: seven places cost no more to move.
        expect(quote(pro, max, 7, start)).toBe(quote(pro, max, 4, start));
        // A different rate counts only the places past those included.
        expect(quote(pro, { ...max, perMember: 200 }, 7, start)).toBe(1000 + 3 * 50);
        // Each line rounds on its own: 3 × 150 × 1/3 is 150 exactly, 3000 × 1/3 is 1000.
        expect(quote({ ...pro, base: 1001 }, max, 4, at(1 / 3))).toBe(1000 - 334);
    });

    test('a downgrade costs nothing now, and nothing is left past the period', () => {
        expect(quote(max, pro, 7, start)).toBe(0);
        expect(quote(pro, max, 4, end)).toBe(0);
        expect(quote(pro, max, 4, new Date(end.getTime() + DAY))).toBe(0);
        expect(quote(pro, max, 4, new Date(start.getTime() - DAY))).toBe(1000);
    });

    test('space to free rounds up, never to nothing, and the rest to the nearest hundredth', () => {
        expect(billing.spaceOf(PLUS_POOL)).toBe('800 GB');
        expect(billing.spaceOf(MAX_POOL)).toBe('4 TB');
        expect(billing.spaceOf(1n, 'up')).toBe('0.01 MB');
        expect(billing.spaceOf(GIB + 1n, 'up')).toBe('1.01 GB');
        expect(billing.spaceOf(GIB + 1n)).toBe('1 GB');
        expect(billing.spaceOf((15n * GIB) / 10n)).toBe('1.5 GB');
    });
});

describe('family checkout on a tier', () => {
    test('four places are included and the floor; a family with more members buys them all', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        expect(polar.checkouts.at(-1)).toMatchObject({ units: 4, min_units: 4, max_units: 20 });
        const bigger = await createTestAccount();
        const others = [];
        for (let index = 0; index < 4; index++) others.push(await createTestAccount());
        const five = await createTestFamily({
            organizerId: bigger.userId,
            members: others.map((other) => ({ userId: other.userId, roles: ['members'] })),
            pooled: true,
        });
        await expect(
            billing.startGroupCheckout(userOf(bigger), five.groupId, {
                productId: PLUS,
                units: 4,
            }),
        ).rejects.toMatchObject({ status: 400 });
        await billing.startGroupCheckout(userOf(bigger), five.groupId, { productId: PLUS });
        expect(polar.checkouts.at(-1)).toMatchObject({ units: 5, min_units: 5 });
    });
    test('a first plan is only one on sale: never a tier replaced since, nor the single plan beside the tiers', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        const NEW_PRO = 'b7777777-aaaa-4aaa-8aaa-b77777777777';
        const before = polar.checkouts.length;
        // The single Family plan from before the tiers isn't offered beside them.
        await expect(
            billing.startGroupCheckout(userOf(organizer), groupId, { productId: FAMILY }),
        ).rejects.toMatchObject({ status: 404 });
        const clock = vi.spyOn(Date, 'now');
        catalogueClock += 10 * 60_000;
        polar.products.push({
            ...tierProduct(NEW_PRO, 'Family Pro (monthly)', 'pro', FAMILY_POOL, { usd: 2200 }),
            created_at: '2026-10-20T00:00:00Z',
        } as never);
        try {
            clock.mockReturnValue(new Date().getTime() + catalogueClock);
            await expect(
                billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY }),
            ).rejects.toMatchObject({ status: 404 });
            expect(polar.checkouts.length).toBe(before);
            await billing.startGroupCheckout(userOf(organizer), groupId, { productId: NEW_PRO });
            expect(polar.checkouts.at(-1)).toMatchObject({ products: [NEW_PRO] });
        } finally {
            polar.products.splice(polar.products.length - 1, 1);
            clock.mockReturnValue(new Date().getTime() + catalogueClock + 5 * 60_000);
            await billing.listCatalogue();
            clock.mockRestore();
        }
    });
});

describe('where Polar sends a family’s payer back', () => {
    // The family page is Account → Family, /app/family (docs/families-shared-pool.md 7.2). A
    // return to another page (an old address, or one without the checkout id) would leave the
    // payer without "Finishing your payment…", or on a redirect that might not keep it.
    test('checkout returns to /app/family with the checkout id, and the portal to /app/family', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        expect(polar.checkouts.at(-1)).toMatchObject({
            success_url: 'http://localhost:5173/app/family?checkout_id={CHECKOUT_ID}',
            return_url: 'http://localhost:5173/app/family',
        });
        const { payer, groupId: paid } = await familyOnPlan({ members: 1 });
        await billing.createGroupPortalSession(payer, paid);
        expect(polar.sessions.at(-1)).toMatchObject({
            return_url: 'http://localhost:5173/app/family',
        });
    });
});

describe('family checkout and webhooks', () => {
    test('checkout makes one team customer owned by the payer, and the plan reaches the family through a delivery', async () => {
        const organizer = await createTestAccount();
        const member = await createTestAccount();
        const { groupId, areaIds } = await createTestFamily({
            organizerId: organizer.userId,
            members: [{ userId: member.userId, roles: ['members'] }],
            pooled: true,
        });
        // A manager without `billing` cannot buy for the family.
        await expect(
            billing.startGroupCheckout(userOf(member), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 403 });
        // Past the family maximum: refused before anything is made at Polar.
        await expect(
            billing.startGroupCheckout(userOf(organizer), groupId, {
                productId: PRO_FAMILY,
                units: 21,
            }),
        ).rejects.toMatchObject({ status: 400 });
        expect(polar.calls.filter((call) => call.startsWith('customers.create'))).toEqual([]);
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const customer = polar.customers.get(`group:${groupId}`);
        expect(customer).toMatchObject({ type: 'team', members: [organizer.userId] });
        // Polar learns nothing of the family but that it is one: not its name.
        expect(customer?.name).toBe('HushOS family');
        expect(polar.checkouts.at(-1)).toMatchObject({
            products: [PRO_FAMILY],
            customer_id: customer?.id,
            units: 4,
            min_units: 4,
            max_units: 20,
            metadata: { hushos_group_id: groupId },
        });
        expect(polar.checkouts.at(-1)).not.toHaveProperty('customer_email');
        // Another payer's family is theirs while its plan runs (and open to a billing holder once
        // it has none): see 'a new payer'.
        // Before the plan: the organizer alone, and an empty pool.
        expect(await seatLimit(groupId)).toBeNull();
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(0n);
        familySubscription(groupId, { units: 7 });
        const delivery = await signedWebhook({
            type: 'customer.state_changed',
            data: { id: customer?.id, external_id: `group:${groupId}`, type: 'team' },
        });
        expect((await billing.handleWebhook(delivery)).status).toBe(200);
        expect(polar.calls).toContain(`customers.getStateExternal:group:${groupId}`);
        expect(await seatLimit(groupId)).toBe(7);
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(FAMILY_POOL);
        // The family already has a plan: no second checkout.
        await expect(
            billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
    });

    test('a plan Polar ended is read on its own and leaves the family with no seats or pool', async () => {
        const { groupId, areaIds, subscription } = await familyOnPlan({ units: 8 });
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        expect(polar.calls).toContain(`subscriptions.get:${subscription.id}`);
        expect(await seatLimit(groupId)).toBeNull();
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(0n);
    });

    test('a delivery for a group HushOS never billed changes nothing', async () => {
        const organizer = await createTestAccount();
        const { groupId, areaIds } = await createTestFamily({ organizerId: organizer.userId });
        await billing.handleWebhook(
            await signedWebhook({
                type: 'customer.state_changed',
                data: { id: 'cus_x', external_id: `group:${groupId}`, type: 'team' },
            }),
        );
        // No pool appears, so the area keeps its own allowance.
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(10n * GIB);
    });
});

describe('family places', () => {
    test('a raise is capped by HushOS at the family maximum, since Polar caps nothing', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 18 });
        await expect(billing.setGroupUnits(payer, groupId, 21)).rejects.toMatchObject({
            status: 400,
            message: 'A family can have at most 20 members.',
        });
        expect(raises()).toEqual([]);
        expect(subscription.units).toBe(18);
        // An admission at the family maximum asks Polar for nothing either.
        await billing.setGroupUnits(payer, groupId, 20);
        for (let used = await groupsRepository.seatsUsed(groupId); used < 20; used++)
            await setTestMember({
                groupId,
                userId: (await createTestAccount()).userId,
                state: 'active',
            });
        polar.calls = [];
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toMatchObject({
            status: 'cap',
            max: 20,
        });
        expect(raises()).toEqual([]);
    });

    test('one raise fills a family from its four included places to twenty, charged once', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        expect(subscription.units).toBe(4);
        await billing.setGroupUnits(payer, groupId, 20);
        // One immediate charge at Polar for all sixteen places, not four raises of a few each.
        expect(raises()).toEqual([
            `subscriptions.update:${subscription.id}:{"units":20,"proration_behavior":"invoice"}`,
        ]);
        expect(subscription.units).toBe(20);
        expect(await seatLimit(groupId)).toBe(20);
        expect((await priced(billing.getGroupBilling(payer, groupId))).subscription).toMatchObject({
            units: 20,
            paidUnits: 20,
        });
    });

    test('past the maximum is refused from a raise still waiting for the bank, and nothing more is charged', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        // Twelve more, which the bank wants confirmed: Polar holds sixteen, four paid for.
        polar.raiseRefusal = { error: 'PaymentActionRequired', detail: 'Confirm the payment.' };
        polar.raiseLeavesOrder = true;
        expect(await billing.setGroupUnits(payer, groupId, 16)).toMatchObject({
            confirmPayment: true,
        });
        expect(subscription.units).toBe(16);
        await billing.reconcileGroup(groupId);
        expect((await priced(billing.getGroupBilling(payer, groupId))).subscription).toMatchObject({
            units: 16,
            paidUnits: 4,
        });
        polar.raiseRefusal = null;
        polar.raiseLeavesOrder = false;
        // Five more from the sixteen held is past twenty, however few of them are paid for.
        await expect(billing.setGroupUnits(payer, groupId, 21)).rejects.toMatchObject({
            status: 400,
            message: 'A family can have at most 20 members.',
        });
        expect(raises()).toHaveLength(1);
        expect(subscription.units).toBe(16);
        expect(await seatLimit(groupId)).toBe(4);
    });

    test('an explicit raise replaces a scheduled cut: no places paid for and blocked', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 8 });
        await billing.setGroupUnits(payer, groupId, 6);
        expect(subscription).toMatchObject({ units: 8, pending_update: { units: 6 } });
        // The cut blocks admissions at once.
        expect(await seatLimit(groupId)).toBe(6);
        await billing.setGroupUnits(payer, groupId, 9);
        expect(subscription).toMatchObject({ units: 9, pending_update: null });
        expect(await seatLimit(groupId)).toBe(9);
        const summary = await priced(billing.getGroupBilling(payer, groupId));
        expect(summary.subscription).toMatchObject({ units: 9, pendingUnits: null });
        expect(
            (await billingRepository.getLiveGroupSubscription(groupId))?.intendedUnits,
        ).toBeNull();
        // Nothing puts the cut back later either.
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update).toBeNull();
        // Below the members admitted, or the plan's six, a cut is refused before Polar.
        polar.calls = [];
        await expect(billing.setGroupUnits(payer, groupId, 5)).rejects.toMatchObject({
            status: 400,
        });
        expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual([]);
    });

    test('a scheduled cut that blocks the payer’s admission moves up, free', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 9, members: 5 });
        await billing.setGroupUnits(payer, groupId, 6);
        const seventh = await createTestAccount();
        await setTestMember({ groupId, userId: seventh.userId, state: 'accepted' });
        polar.calls = [];
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
        expect(raises()).toEqual([]);
        expect(subscription).toMatchObject({ units: 9, pending_update: { units: 7 } });
        expect(await seatLimit(groupId)).toBe(7);
    });

    test('an admission that lands while a cut is scheduled moves the cut up to the members', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 8, members: 5 });
        // The payer counts six members and cuts to six; a seventh is admitted before the cut lands.
        polar.beforeCut = async () =>
            setTestMember({
                groupId,
                userId: (await createTestAccount()).userId,
                state: 'active',
            });
        await billing.setGroupUnits(payer, groupId, 6);
        expect(subscription).toMatchObject({ units: 8, pending_update: { units: 7 } });
        expect(await seatLimit(groupId)).toBe(7);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.intendedUnits).toBe(7);
    });

    test('a declined raise says the bank declined it and changes nothing; a confirmation goes to the portal', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6 });
        // As the India card was refused above the RBI limit (spike E8).
        polar.raiseRefusal = {
            error: 'PaymentFailed',
            detail: 'Payment failed with reason: card_error.',
        };
        // Told apart by its code, so the dialog offers Card and invoices for another card.
        await expect(billing.setGroupUnits(payer, groupId, 7)).rejects.toMatchObject({
            status: 402,
            code: 'declined',
            message: expect.stringMatching(/bank declined/),
        });
        expect(subscription.units).toBe(6);
        expect(await seatLimit(groupId)).toBe(6);
        // Nothing waits in the portal for a decline: no session is opened.
        expect(polar.sessions).toEqual([]);
        // The bank wants the payer to confirm (3-D Secure, an Indian e-mandate): the portal.
        polar.raiseRefusal = {
            error: 'PaymentActionRequired',
            detail: 'The payment requires an action.',
        };
        const confirm = await billing.setGroupUnits(payer, groupId, 7);
        expect(confirm).toMatchObject({
            confirmPayment: true,
            url: `https://polar.test/portal/${polar.customers.get(`group:${groupId}`)?.id}/${payer.id}`,
        });
        expect(subscription.units).toBe(6);
        expect(await seatLimit(groupId)).toBe(6);
    });

    test('a raise counted from a total that has changed since is refused and charges nothing', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6 });
        const moved = {
            status: 409,
            message: 'The number of places just changed. Check the new total and try again.',
        };
        // Another tab raised to seven; this one, still showing six, asks for eight.
        subscription.units = 7;
        await expect(billing.setGroupUnits(payer, groupId, 8, 6)).rejects.toMatchObject(moved);
        // Even when the absolute count would already be there: nothing was bought by this ask.
        await expect(billing.setGroupUnits(payer, groupId, 7, 6)).rejects.toMatchObject(moved);
        expect(raises()).toEqual([]);
        // The summary it then reads shows Polar's seven, so the next ask counts from there.
        expect(await billing.getGroupBilling(payer, groupId)).toMatchObject({
            subscription: { units: 7 },
        });
        // A raise that lands between the first read and the one under the claim, too.
        polar.afterGet = () => {
            subscription.units = 8;
        };
        await expect(billing.setGroupUnits(payer, groupId, 9, 7)).rejects.toMatchObject(moved);
        expect(raises()).toEqual([]);
        // Counted from the total Polar has, it goes through.
        await billing.setGroupUnits(payer, groupId, 10, 8);
        expect(subscription.units).toBe(10);
        expect(raises()).toHaveLength(1);
    });

    test('a raise from a total another tab has since passed is refused, never scheduled as a cut', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6 });
        // Tab A quoted six to eight; tab B raised to ten, and the mirror has caught up.
        subscription.units = 10;
        await billing.reconcileGroup(groupId);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.units).toBe(10);
        polar.calls = [];
        await expect(billing.setGroupUnits(payer, groupId, 8, 6)).rejects.toMatchObject({
            status: 409,
            message: 'The number of places just changed. Check the new total and try again.',
        });
        // Nothing asked of Polar, no cut waiting for the renewal.
        expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual([]);
        expect(subscription.pending_update ?? null).toBeNull();
        expect(
            (await billingRepository.getLiveGroupSubscription(groupId))?.intendedUnits,
        ).toBeNull();
        expect(await seatLimit(groupId)).toBe(10);
        // A real cut sends no total, or one above what it asks for, and is still scheduled.
        await billing.setGroupUnits(payer, groupId, 8, 10);
        expect(subscription).toMatchObject({ units: 10, pending_update: { units: 8 } });
    });

    test('a stale raise below the members another tab has since let in is told the total moved', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6 });
        // Tab A quoted six to eight; tab B raised to ten and let in nine members in all.
        subscription.units = 10;
        await billing.reconcileGroup(groupId);
        for (let count = 1; count < 9; count++)
            await setTestMember({
                groupId,
                userId: (await createTestAccount()).userId,
                state: 'active',
            });
        polar.calls = [];
        // Eight is below the nine members, but what A needs to hear is that the total moved.
        await expect(billing.setGroupUnits(payer, groupId, 8, 6)).rejects.toMatchObject({
            status: 409,
            message: 'The number of places just changed. Check the new total and try again.',
        });
        expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual([]);
        expect(subscription.pending_update ?? null).toBeNull();
        // A cut below the members, asked as a cut, is still refused for that.
        await expect(billing.setGroupUnits(payer, groupId, 8)).rejects.toMatchObject({
            status: 400,
        });
    });

    test('an admission gets a place only from the payer, and only on a 200', async () => {
        const { payer, groupId, subscription, others } = await familyOnPlan({
            units: 6,
            members: 5,
        });
        const manager = others[0]!;
        // Full at six. A manager who does not pay cannot buy the seventh place.
        expect(await billing.ensureGroupSeat(groupId, manager.userId)).toEqual({
            status: 'payer',
        });
        expect(raises()).toEqual([]);
        polar.raiseRefusal = { error: 'PaymentFailed', detail: 'card_error' };
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'declined' });
        expect(subscription.units).toBe(6);
        expect(await seatLimit(groupId)).toBe(6);
        polar.raiseRefusal = { error: 'PaymentActionRequired', detail: 'action' };
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({
            status: 'confirm',
            url: expect.stringContaining(payer.id),
        });
        expect(await seatLimit(groupId)).toBe(6);
        polar.raiseRefusal = null;
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
        expect(subscription.units).toBe(7);
        expect(await seatLimit(groupId)).toBe(7);
        // A plan set to end refuses quantity changes at Polar: said so, nothing charged.
        subscription.cancel_at_period_end = true;
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'active',
        });
        polar.calls = [];
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'canceling' });
        expect(raises()).toEqual([]);
    });

    test('without a plan nobody is admitted, and nothing is asked of Polar', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        expect(await billing.ensureGroupSeat(groupId, organizer.userId)).toEqual({
            status: 'no-plan',
        });
        expect(polar.calls).toEqual([]);
    });
});

describe('family portal', () => {
    test('the portal opens for the payer as the team’s member, and for nobody else', async () => {
        const { payer, groupId, others } = await familyOnPlan({ members: 1 });
        const portal = await billing.createGroupPortalSession(payer, groupId);
        const customer = polar.customers.get(`group:${groupId}`);
        expect(portal.url).toBe(`https://polar.test/portal/${customer?.id}/${payer.id}`);
        expect(polar.sessions.at(-1)).toMatchObject({
            external_customer_id: `group:${groupId}`,
            external_member_id: payer.id,
        });
        // A member who manages the family but does not pay holds no `billing`: refused here.
        polar.sessions = [];
        const member = others[0]!;
        await expect(
            billing.createGroupPortalSession(userOf(member), groupId),
        ).rejects.toMatchObject({ status: 403 });
        // A second `billing` holder is still not the payer.
        await setTestMember({
            groupId,
            userId: member.userId,
            state: 'active',
            roles: ['billing', 'members'],
        });
        await expect(
            billing.createGroupPortalSession(userOf(member), groupId),
        ).rejects.toMatchObject({ status: 403 });
        expect(polar.sessions).toEqual([]);
    });

    test('a family without a billing account has no portal', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId });
        await expect(
            billing.createGroupPortalSession(userOf(organizer), groupId),
        ).rejects.toMatchObject({ status: 404 });
        expect(polar.calls).toEqual([]);
    });
});

describe('a family’s payer', () => {
    test('cannot delete their account while the plan is live, and nothing is revoked meanwhile', async () => {
        const { payer, groupId, subscription } = await familyOnPlan();
        subscribe(payer.id, { id: 'sub_personal' });
        await billing.reconcileCustomer(payer.id);
        await expect(billing.revokeForDeletion(payer.id)).rejects.toMatchObject({ status: 409 });
        expect(polar.calls.filter((call) => call.startsWith('subscriptions.revoke'))).toEqual([]);
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        await billing.revokeForDeletion(payer.id);
        expect(polar.calls).toContain('subscriptions.revoke:sub_personal');
    });
});

describe('unpaid places', () => {
    test('a raise waiting for the bank opens no place on sync; its order.paid opens it', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
        polar.raiseRefusal = { error: 'PaymentActionRequired', detail: 'Confirm the payment.' };
        polar.raiseLeavesOrder = true;
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toMatchObject({
            status: 'confirm',
        });
        // Polar kept the seventh place, unpaid: a sync must not open it.
        expect(subscription.units).toBe(7);
        await billing.reconcileGroup(groupId);
        expect(await seatLimit(groupId)).toBe(6);
        expect((await priced(billing.getGroupBilling(payer, groupId))).subscription).toMatchObject({
            units: 7,
            paidUnits: 6,
        });
        // Asking again charges nothing more and still lets nobody in.
        polar.raiseRefusal = null;
        polar.raiseLeavesOrder = false;
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toMatchObject({
            status: 'confirm',
        });
        expect(raises()).toHaveLength(1);
        // The payer confirms in the portal; Polar reports the order paid.
        polar.orders[0]!.status = 'paid';
        const paid = await signedWebhook({
            type: 'order.paid',
            data: {
                id: polar.orders[0]!.id,
                billing_reason: 'subscription_update',
                customer: { id: 'cus_team', external_id: `group:${groupId}` },
            },
        });
        expect((await billing.handleWebhook(paid)).status).toBe(200);
        expect(await seatLimit(groupId)).toBe(7);
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
        expect(raises()).toHaveLength(1);
    });

    test('a raise answered 200 whose order still waits opens nothing either', async () => {
        const { payer, groupId } = await familyOnPlan({ units: 6, members: 5 });
        polar.raiseLeavesOrder = true;
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toMatchObject({
            status: 'confirm',
        });
        expect(await seatLimit(groupId)).toBe(6);
    });

    test(
        'a raise Polar charges a moment after answering opens its places, with no bank step',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
            // As the sandbox showed: the order is pending when Polar answers, paid 1.5 s later.
            polar.chargeSettlesInMs = 1500;
            // An admission's place: the person is let in, nobody is sent to their bank.
            expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
            expect(subscription.units).toBe(7);
            expect(await seatLimit(groupId)).toBe(7);
            // The payer's own raise: no "confirm with your bank", and the places are paid for.
            const added = await billing.setGroupUnits(payer, groupId, 9, 7);
            expect(added).not.toHaveProperty('confirmPayment');
            expect(added.url).toBeNull();
            expect(await seatLimit(groupId)).toBe(9);
            expect(
                (await priced(billing.getGroupBilling(payer, groupId))).subscription,
            ).toMatchObject({
                units: 9,
                paidUnits: 9,
            });
            expect(raises()).toHaveLength(2);
        },
    );

    test(
        'a raise whose order Polar makes only after answering, still unpaid, opens no place',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId } = await familyOnPlan({ units: 6, members: 5 });
            // A raise a moment earlier, paid at once: its order must not pass for the next one's.
            expect(await billing.setGroupUnits(payer, groupId, 7, 6)).not.toHaveProperty(
                'confirmPayment',
            );
            expect(await seatLimit(groupId)).toBe(7);
            // Polar answers the next raise with no order made yet; it appears, pending, after.
            polar.raiseOrderLagMs = 300;
            polar.chargeSettlesInMs = Number.POSITIVE_INFINITY;
            expect(await billing.setGroupUnits(payer, groupId, 9, 7)).toMatchObject({
                confirmPayment: true,
                url: expect.stringContaining(payer.id),
            });
            expect(await seatLimit(groupId)).toBe(7);
            expect(
                (await priced(billing.getGroupBilling(payer, groupId))).subscription,
            ).toMatchObject({
                units: 9,
                paidUnits: 7,
            });
            // Nor does a sync open them while the order waits.
            await billing.reconcileGroup(groupId);
            expect(await seatLimit(groupId)).toBe(7);
        },
    );

    test(
        'a raise whose order Polar makes after answering and charges within the wait opens its places',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId } = await familyOnPlan({ units: 6, members: 5 });
            polar.raiseOrderLagMs = 300;
            polar.chargeSettlesInMs = 1000;
            expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
            expect(await seatLimit(groupId)).toBe(7);
            expect(
                (await priced(billing.getGroupBilling(payer, groupId))).subscription,
            ).toMatchObject({
                units: 7,
                paidUnits: 7,
            });
        },
    );

    test('places Polar holds with their order still a draft open nothing on sync, until it is paid', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
        // Raised at Polar; its change order made but not finalized yet, so not "pending".
        subscription.units = 8;
        polar.orders.push({
            id: 'order_draft_raise',
            subscription_id: subscription.id,
            status: 'draft',
            due_amount: 0,
            created_at: new Date().toISOString(),
            product_id: subscription.product_id,
            billing_reason: 'subscription_update',
            units: null,
        });
        await billing.reconcileGroup(groupId);
        expect(await seatLimit(groupId)).toBe(6);
        expect((await priced(billing.getGroupBilling(payer, groupId))).subscription).toMatchObject({
            units: 8,
            paidUnits: 6,
        });
        // Nor does asking for the place again let anyone in while it is a draft.
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toMatchObject({
            status: 'confirm',
        });
        expect(raises()).toEqual([]);
        // Finalized and paid: the next sync opens them.
        polar.orders.at(-1)!.status = 'paid';
        await billing.reconcileGroup(groupId);
        expect(await seatLimit(groupId)).toBe(8);
    });

    test(
        'a raise paid during the wait opens its places even after a sync wrote it pending meanwhile',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
            polar.chargeSettlesInMs = 3000;
            const raising = billing.setGroupUnits(payer, groupId, 8, 6);
            // Polar has the raise; a delivery's sync lands while its order still waits, and is
            // written with a newer reading than Polar's answer to the raise.
            await vi.waitFor(() => expect(subscription.units).toBe(8));
            await billing.reconcileGroup(groupId);
            expect(await seatLimit(groupId)).toBe(6);
            const added = await raising;
            expect(added).not.toHaveProperty('confirmPayment');
            expect(await seatLimit(groupId)).toBe(8);
            expect(
                (await priced(billing.getGroupBilling(payer, groupId))).subscription,
            ).toMatchObject({
                units: 8,
                paidUnits: 8,
            });
        },
    );

    test('a raise on a tier the family had before is told apart from that tier’s old orders', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 4,
        });
        // Long ago a change order on Family Pro was voided; since, twenty orders on Family Plus,
        // so it is past the plan's newest twenty, though among Family Pro's own.
        polar.orders.push({
            id: 'order_void_pro',
            subscription_id: subscription.id,
            status: 'void',
            due_amount: 0,
            created_at: new Date(Date.now() - 400 * DAY).toISOString(),
            product_id: PRO_FAMILY,
            billing_reason: 'subscription_update',
            units: null,
        });
        for (let index = 0; index < 20; index++)
            polar.orders.push({
                id: `order_plus_${index}`,
                subscription_id: subscription.id,
                status: 'paid',
                due_amount: 0,
                created_at: new Date(Date.now() - (390 - index * 15) * DAY).toISOString(),
                product_id: PLUS,
                billing_reason: 'subscription_cycle',
            });
        const added = await billing.setGroupUnits(payer, groupId, 6, 4);
        expect(added).not.toHaveProperty('confirmPayment');
        expect(await seatLimit(groupId)).toBe(6);
    });

    test(
        'a raise answers well inside the browser’s 30 s however slowly Polar lists orders',
        {
            timeout: 60_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId } = await familyOnPlan({ units: 6, members: 5 });
            // The bank holds the raise, and every order listing takes 2 s: each read of the wait is
            // two listings, so seven reads and the waits between them would take 34 s.
            polar.raiseLeavesOrder = true;
            polar.slowOrderReadsMs = 2000;
            const started = performance.now();
            expect(await billing.setGroupUnits(payer, groupId, 7, 6)).toMatchObject({
                confirmPayment: true,
            });
            expect(performance.now() - started).toBeLessThan(20_000);
            expect(await seatLimit(groupId)).toBe(6);
        },
    );

    test(
        'a raise Polar answers slowly after slow reads gets its full timeout, and is recorded',
        {
            timeout: 60_000,
        },
        async () => {
            const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
            // The reads before the raise take 3.6 s; Polar then takes 14.8 s to answer it, within the
            // call's own 15 s but more than an 18 s deadline would have left it.
            polar.slowOrderReadsMs = 1800;
            polar.beforeRaise = async () => {
                polar.slowOrderReadsMs = 0;
            };
            polar.slowChangeMs = 14_800;
            const started = performance.now();
            expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
            expect(performance.now() - started).toBeLessThan(26_000);
            expect(subscription.units).toBe(7);
            expect(await seatLimit(groupId)).toBe(7);
            expect(
                (await priced(billing.getGroupBilling(payer, groupId))).subscription,
            ).toMatchObject({
                units: 7,
                paidUnits: 7,
            });
        },
    );

    test('a raise whose answer is lost after Polar made it is answered from what Polar holds', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
        polar.changeAnswerLost = true;
        const added = await billing.setGroupUnits(payer, groupId, 7, 6);
        expect(added).not.toHaveProperty('confirmPayment');
        expect(subscription.units).toBe(7);
        expect(await seatLimit(groupId)).toBe(7);
        expect((await priced(billing.getGroupBilling(payer, groupId))).subscription).toMatchObject({
            units: 7,
            paidUnits: 7,
        });
    });

    test('a raise whose answer is lost, with the plan unreadable after, never says nothing was charged', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
        polar.changeAnswerLost = true;
        // Polar makes the raise, then stops answering anything for a while.
        polar.beforeRaise = async () => {
            polar.unauthorized = true;
        };
        const refusal = await billing.setGroupUnits(payer, groupId, 7, 6).then(
            () => null,
            (error: Error) => error,
        );
        expect(refusal).toMatchObject({ status: 503 });
        expect(refusal?.message).toMatch(/couldn’t tell whether the places were added/);
        expect(refusal?.message).not.toMatch(/nothing was charged|try again/i);
        expect(subscription.units).toBe(7);
        expect(await seatLimit(groupId)).toBe(6);
        // The next reconcile reads what Polar holds and opens the paid places.
        polar.unauthorized = false;
        await billing.reconcileGroup(groupId);
        expect(await seatLimit(groupId)).toBe(7);
    });

    test('a raise whose order is still not made when the wait ends goes to the bank', async () => {
        const { payer, groupId } = await familyOnPlan({ units: 6, members: 5 });
        // Made paid, but only after the (test-short) wait has run out.
        polar.raiseOrderLagMs = 2000;
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toMatchObject({
            status: 'confirm',
        });
        expect(await seatLimit(groupId)).toBe(6);
    });

    test(
        'a raise whose charge still waits after the settle window goes to the bank, without holding the request long',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId } = await familyOnPlan({ units: 6, members: 5 });
            // Pending for good: the bank wants the payer (3-D Secure, an e-mandate).
            polar.raiseLeavesOrder = true;
            const started = performance.now();
            expect(await billing.setGroupUnits(payer, groupId, 7, 6)).toMatchObject({
                confirmPayment: true,
                url: expect.stringContaining(payer.id),
            });
            // Answered well inside Polar's 15 s timeout on the request that waits.
            expect(performance.now() - started).toBeLessThan(10_000);
            expect(await seatLimit(groupId)).toBe(6);
            expect(
                (await priced(billing.getGroupBilling(payer, groupId))).subscription,
            ).toMatchObject({
                units: 7,
                paidUnits: 6,
            });
        },
    );
});

describe('cuts Polar lost', () => {
    test('a recorded cut Polar lost is re-issued by reconcile; a refusal is queued and the retry puts it back', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 8 });
        const queued: string[] = [];
        billing.setCutRetryQueue(async (id) => {
            queued.push(id);
        });
        await billing.setGroupUnits(payer, groupId, 6);
        // Polar drops the cut on its own, and refuses it back once.
        subscription.pending_update = null;
        polar.cutFailures = 1;
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update).toBeNull();
        expect(queued).toEqual([groupId]);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.intendedUnits).toBe(6);
        // The job's first run meets Polar failing again and throws, so pg-boss retries it.
        polar.cutFailures = 1;
        await expect(billing.reissueCut(groupId)).rejects.toBeInstanceOf(PolarClientError);
        expect(subscription.pending_update).toBeNull();
        await billing.reissueCut(groupId);
        expect(subscription).toMatchObject({ units: 8, pending_update: { units: 6 } });
        expect(await seatLimit(groupId)).toBe(6);
        // Run again (a duplicate job), it asks Polar for nothing.
        polar.calls = [];
        await billing.reissueCut(groupId);
        expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual([]);
    });

    test('the daily reconcile re-issues a recorded cut, never below the members, and forgets it once it applied', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 9, members: 5 });
        await billing.setGroupUnits(payer, groupId, 6);
        subscription.pending_update = null;
        // A seventh member arrived since, and arrives again while the cut is re-issued.
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'active',
        });
        polar.beforeCut = async () =>
            setTestMember({
                groupId,
                userId: (await createTestAccount()).userId,
                state: 'active',
            });
        await billing.reconcileGroup(groupId);
        expect(subscription).toMatchObject({ units: 9, pending_update: { units: 8 } });
        // The period renews at eight: nothing is due any more.
        subscription.units = 8;
        subscription.pending_update = null;
        await billing.reconcileGroup(groupId);
        expect(
            (await billingRepository.getLiveGroupSubscription(groupId))?.intendedUnits,
        ).toBeNull();
        expect(subscription.pending_update).toBeNull();
    });
});

describe('review fixes', () => {
    test('a raise whose orders cannot be read opens no place', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
        polar.ordersFail = true;
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toMatchObject({
            status: 'confirm',
        });
        expect(subscription.units).toBe(7);
        expect(await seatLimit(groupId)).toBe(6);
    });

    test('a raise left unconfirmed past seven days is cut back to the places paid for', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6, members: 5 });
        polar.raiseRefusal = { error: 'PaymentActionRequired', detail: 'Confirm the payment.' };
        polar.raiseLeavesOrder = true;
        await billing.ensureGroupSeat(groupId, payer.id);
        expect(subscription.units).toBe(7);
        // Six days: the payer may still answer their bank.
        polar.orders[0]!.created_at = new Date(Date.now() - 6 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update).toBeNull();
        polar.orders[0]!.created_at = new Date(Date.now() - 8 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        expect(subscription).toMatchObject({ units: 7, pending_update: { units: 6 } });
        expect(await seatLimit(groupId)).toBe(6);
        // Day nine: the payer answers their bank and the order is paid. The cut is withdrawn,
        // and nothing re-issues it.
        polar.orders[0]!.status = 'paid';
        polar.calls = [];
        await billing.reconcileGroup(groupId);
        expect(subscription).toMatchObject({ units: 7, pending_update: null });
        expect(await seatLimit(groupId)).toBe(7);
        expect(await billingRepository.getLiveGroupSubscription(groupId)).toMatchObject({
            paidUnits: 7,
            intendedUnits: null,
            intendedStale: false,
        });
        expect(polar.calls.filter((call) => call.includes('next_period'))).toEqual([]);
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update).toBeNull();
    });

    test('a payer’s own cut is not withdrawn when a raise is paid', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 9, members: 5 });
        await billing.setGroupUnits(payer, groupId, 7);
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update).toEqual(expect.objectContaining({ units: 7 }));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.intendedStale).toBe(
            false,
        );
    });

    test('a plan whose product an operator edited out of the catalogue is never swept as ended', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 8 });
        await withFamilyProductEdited(async () => {
            await billing.reconcileGroup(groupId);
        });
        const live = await billingRepository.getLiveGroupSubscription(groupId);
        expect(live).toMatchObject({ id: subscription.id, status: 'active', endedAt: null });
        expect(await seatLimit(groupId)).toBe(8);
        expect(await billingRepository.listGroupsPaidBy(payer.id)).toEqual([groupId]);
        await expect(billing.revokeForDeletion(payer.id)).rejects.toMatchObject({ status: 409 });
    });

    test('a cut on a plan HushOS cannot read is refused, and Polar is not asked', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 8 });
        await withFamilyProductEdited(async () => {
            polar.calls = [];
            await expect(billing.setGroupUnits(payer, groupId, 6)).rejects.toMatchObject({
                status: 503,
            });
        });
        expect(polar.calls.filter((call) => call.startsWith('subscriptions.update'))).toEqual([]);
        expect(subscription.pending_update).toBeNull();
    });

    test('a former payer can still open the portal and pay for less, but not for more', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 8 });
        await setTestMember({ groupId, userId: payer.id, state: 'left' });
        expect((await billing.createGroupPortalSession(payer, groupId)).url).toContain(payer.id);
        await billing.setGroupUnits(payer, groupId, 6);
        expect(subscription.pending_update).toEqual(expect.objectContaining({ units: 6 }));
        await expect(billing.setGroupUnits(payer, groupId, 9)).rejects.toMatchObject({
            status: 404,
        });
        expect(subscription.units).toBe(8);
    });

    test('a checkout is refused while Polar holds a plan HushOS has not seen yet', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        familySubscription(groupId, { units: 7 });
        polar.checkouts = [];
        await expect(
            billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
        expect(polar.checkouts).toEqual([]);
        // The plan it found reached the family.
        expect(await seatLimit(groupId)).toBe(7);
    });

    test('a family’s sync is rate-limited per person', async () => {
        const { payer, groupId } = await familyOnPlan();
        for (let index = 0; index < 10; index++) await billing.syncGroup(payer, groupId);
        await expect(billing.syncGroup(payer, groupId)).rejects.toMatchObject({ status: 429 });
    });
});

describe('family summary', () => {
    test('a member without billing, a manager included, sees the plan’s name and the pool, nothing priced, and can’t refresh it', async () => {
        const { payer, groupId, areaIds, subscription, others } = await familyOnPlan({
            units: 7,
            members: 1,
        });
        const member = await createTestAccount();
        await setTestMember({ groupId, userId: member.userId, state: 'active' });
        await setTestUsedBytes(areaIds[0]!, 300n * GIB);
        const glance = {
            enabled: true,
            view: 'member',
            hasPlan: true,
            planName: 'Family (monthly)',
            storage: { usedBytes: (300n * GIB).toString(), quotaBytes: FAMILY_POOL.toString() },
            // Their own files exactly, the folders rounded, and nobody else's.
            usage: { ownBytes: '0', foldersBytes: (300n * GIB).toString(), members: null },
        };
        // Exactly these fields: no product, places, payer, status or amounts.
        expect(await billing.getGroupBilling(userOf(member), groupId)).toEqual(glance);
        // A manager without `billing` (familyOnPlan's others hold `members`) gets the same,
        // with each member's own files rounded (see 'who stores what').
        expect(await billing.getGroupBilling(userOf(others[0]!), groupId)).toEqual({
            ...glance,
            usage: { ...glance.usage, members: expect.any(Array) },
        });
        for (const who of [member, others[0]!])
            await expect(billing.syncGroup(userOf(who), groupId)).rejects.toMatchObject({
                status: 403,
            });
        // The payer gets the amounts, and the period a raise is prorated over.
        const full = await priced(billing.getGroupBilling(payer, groupId));
        expect(full.subscription).toMatchObject({
            amount: 1500,
            currency: 'usd',
            currentPeriodStart: subscription.current_period_start,
        });
        expect(full.plans.length).toBeGreaterThan(0);
        // Someone outside the family learns nothing of it.
        const outsider = await createTestAccount();
        await expect(billing.getGroupBilling(userOf(outsider), groupId)).rejects.toMatchObject({
            status: 404,
        });
        // Nor does someone who only accepted an invitation.
        const waiting = await createTestAccount();
        await setTestMember({ groupId, userId: waiting.userId, state: 'accepted' });
        await expect(billing.getGroupBilling(userOf(waiting), groupId)).rejects.toMatchObject({
            status: 404,
        });
    });

    test('the pool counts every family folder, and a plan that ended is named with its end', async () => {
        const organizer = await createTestAccount();
        const { groupId, areaIds } = await createTestFamily({
            organizerId: organizer.userId,
            areas: 2,
            pooled: true,
        });
        const before = await priced(billing.getGroupBilling(userOf(organizer), groupId));
        // Never paid: nothing ended, so it is a family still choosing, not a lapsed one.
        expect(before).toMatchObject({ subscription: null, lastPlan: null });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const subscription = familySubscription(groupId, { units: 6 });
        await billing.reconcileGroup(groupId);
        await setTestUsedBytes(areaIds[0]!, 5n * GIB);
        await setTestUsedBytes(areaIds[1]!, 7n * GIB);
        expect((await billing.getGroupBilling(userOf(organizer), groupId)).storage).toEqual({
            usedBytes: (12n * GIB).toString(),
            quotaBytes: FAMILY_POOL.toString(),
        });
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        const after = await priced(billing.getGroupBilling(userOf(organizer), groupId));
        expect(after.subscription).toBeNull();
        expect(after.lastPlan?.productName).toBe('Family (monthly)');
        expect(Date.parse(after.lastPlan!.endedAt)).toBeGreaterThan(Date.now() - 60_000);
        // The files stay; the pool they count against is gone until a plan returns.
        expect(after.storage).toEqual({ usedBytes: (12n * GIB).toString(), quotaBytes: '0' });
    });

    test('a family made before plans were sold has no pool until a plan, and none left once it ends', async () => {
        const organizer = await createTestAccount();
        // No group_storage row: its folder keeps its own 10 GB, as before billing.
        const { groupId, areaIds } = await createTestFamily({ organizerId: organizer.userId });
        expect(
            (await priced(billing.getGroupBilling(userOf(organizer), groupId))).storage,
        ).toBeNull();
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(10n * GIB);
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const subscription = familySubscription(groupId, { units: 6 });
        await billing.reconcileGroup(groupId);
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(FAMILY_POOL);
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        // Lapsed: the pool row stays at zero, so the old per-folder allowance never comes back.
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(0n);
        expect((await priced(billing.getGroupBilling(userOf(organizer), groupId))).storage).toEqual(
            {
                usedBytes: '0',
                quotaBytes: '0',
            },
        );
    });
});

describe('a new payer', () => {
    test('once the plan has ended, another billing holder checks out and becomes the payer, at Polar too', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 6 });
        const heir = await createTestAccount();
        await setTestMember({ groupId, userId: heir.userId, state: 'active', roles: ['billing'] });
        // While the plan runs, the payer stays the payer.
        await expect(
            billing.startGroupCheckout(userOf(heir), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        polar.calls = [];
        await billing.startGroupCheckout(userOf(heir), groupId, { productId: PRO_FAMILY });
        const customer = polar.customers.get(`group:${groupId}`)!;
        // The heir is the owner, and the former payer is off the customer.
        expect(customer.members).toEqual([heir.userId]);
        expect(customer.metadata?.hushos_payer).toBe(heir.userId);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(heir.userId);
        expect(polar.checkouts.at(-1)).toMatchObject({ customer_id: customer.id });
        // The family's billing page names the new payer to both of them.
        expect((await priced(billing.getGroupBilling(userOf(heir), groupId))).payer).toEqual({
            userId: heir.userId,
            you: true,
        });
        // The former payer has no portal into it now.
        await expect(billing.createGroupPortalSession(payer, groupId)).rejects.toMatchObject({
            status: 403,
        });
    });

    test.each(['unpaid', 'incomplete'])(
        'a plan kept while %s is no plan to buy against: another billing holder checks out, ending it first, and becomes the payer',
        async (status) => {
            const { groupId, subscription } = await familyOnPlan({ units: 6 });
            const heir = await createTestAccount();
            await setTestMember({
                groupId,
                userId: heir.userId,
                state: 'active',
                roles: ['billing'],
            });
            // Kept, not ended: Polar may still take a payment for it. It gives the family
            // nothing, so it holds nobody to it, but it is ended before the new payer's
            // checkout, so the old payer's card can't be charged for it beside the new plan.
            subscription.status = status;
            await billing.reconcileGroup(groupId);
            expect(await billingRepository.getGroupSubscription(subscription.id)).toMatchObject({
                status,
                endedAt: null,
            });
            polar.calls = [];
            await billing.startGroupCheckout(userOf(heir), groupId, {
                productId: PRO_FAMILY,
                endLapsed: [subscription.id],
            });
            expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(
                heir.userId,
            );
            expect(polar.customers.get(`group:${groupId}`)!.members).toEqual([heir.userId]);
            expect(callsTo('checkouts.create')).toHaveLength(1);
            // Revoked before the payer changed at Polar (a refused revoke leaves the payer as they
            // were), and before the checkout.
            const revoked = polar.calls.indexOf(`subscriptions.revoke:${subscription.id}`);
            expect(revoked).toBeGreaterThanOrEqual(0);
            expect(revoked).toBeLessThan(
                polar.calls.findIndex((call) => call.startsWith('members.createExternal')),
            );
            expect(revoked).toBeLessThan(polar.calls.indexOf('checkouts.create'));
            expect(subscription.ended_at).toBeTruthy();
            expect(
                (await billingRepository.getGroupSubscription(subscription.id))?.endedAt,
            ).not.toBeNull();
        },
    );

    test('an abandoned checkout doesn’t lock the family to whoever started it', async () => {
        const organizer = await createTestAccount();
        const heir = await createTestAccount();
        const { groupId } = await createTestFamily({
            organizerId: organizer.userId,
            members: [{ userId: heir.userId, roles: ['billing'] }],
            pooled: true,
        });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        // Its checkout holds the family until Polar's session expires (one plan per family).
        await expect(
            billing.startGroupCheckout(userOf(heir), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
        await rawSql(
            `update group_checkouts set until = now() - interval '1 second' where group_id = '${groupId}'`,
        );
        await billing.startGroupCheckout(userOf(heir), groupId, { productId: PRO_FAMILY });
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(heir.userId);
        // Someone without `billing` never takes it over.
        const plain = await createTestAccount();
        await setTestMember({ groupId, userId: plain.userId, state: 'active', roles: ['members'] });
        await expect(
            billing.startGroupCheckout(userOf(plain), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 403 });
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(heir.userId);
    });

    test('a plan Polar has that HushOS hasn’t heard of yet still keeps its payer', async () => {
        const organizer = await createTestAccount();
        const heir = await createTestAccount();
        const { groupId } = await createTestFamily({
            organizerId: organizer.userId,
            members: [{ userId: heir.userId, roles: ['billing'] }],
            pooled: true,
        });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        // Paid at Polar; the delivery hasn't arrived.
        familySubscription(groupId, { units: 6 });
        await expect(
            billing.startGroupCheckout(userOf(heir), groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
        expect(polar.customers.get(`group:${groupId}`)!.members).toEqual([organizer.userId]);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(
            organizer.userId,
        );
    });
});

/*
 * A family's plan whose payment didn't go through (`unpaid`, `incomplete`) or that is
 * paused: Polar still holds it, it gives nothing, and a new checkout (or a new payer's)
 * revokes it first, as a person's lapsed plan is (docs/self-hosting.md, When a personal
 * plan's payment fails). Its ending is the family's, worked by the plan-ending job keyed by
 * the family's id: a payment Polar takes after the revoke is refunded whole.
 */
describe('a family plan whose payment failed, or that is paused', () => {
    /* A family on Family Pro whose plan Polar now answers as `status`, reconciled. */
    async function lapsedFamily(status = 'unpaid') {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        family.subscription.status = status;
        await billing.reconcileGroup(family.groupId);
        polar.calls = [];
        endingJobs.length = 0;
        return family;
    }
    /*
     * A checkout the person has confirmed: it ends the family's lapsed plans the page shows (the
     * page's dialog sends their ids, from the summary's mirror).
     */
    const checkout = async (payer: { id: string; name: string; email: string }, groupId: string) =>
        billing.startGroupCheckout(payer, groupId, {
            productId: PRO_FAMILY,
            endLapsed: await billingRepository.listLapsedGroupSubscriptionIds(groupId),
        });
    /* Polar's `order.paid` for a family order `addPaidOrder` made. */
    async function deliverFamilyPaid(groupId: string, subscriptionId: string, orderId: string) {
        const order = [...polar.orders, ...polar.checkoutOrders].find(
            (candidate) => candidate.id === orderId,
        )! as FakeOrder;
        const delivery = await signedWebhook({
            type: 'order.paid',
            data: {
                id: orderId,
                subscription_id: subscriptionId,
                created_at: order.created_at,
                currency: 'usd',
                net_amount: order.net_amount,
                discount_id: order.discount_id ?? null,
                customer: { external_id: `group:${groupId}` },
            },
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            expect((await billing.handleWebhook(delivery)).status).toBe(200);
        } finally {
            warn.mockRestore();
        }
    }
    const creatorWithCode = () =>
        growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });

    test.each(['unpaid', 'incomplete', 'paused'])(
        'a %s plan is revoked before the checkout, its ending written first and its paid orders noted as used',
        async (status) => {
            const { payer, groupId, subscription } = await lapsedFamily(status);
            const original = fakeClient.subscriptions.revoke.bind(fakeClient.subscriptions);
            let endingAtRevoke: unknown = null;
            const spy = vi
                .spyOn(fakeClient.subscriptions, 'revoke')
                .mockImplementation(async (id: string) => {
                    endingAtRevoke = await billingRepository.getPlanEnding(id);
                    return original(id);
                });
            try {
                expect(await checkout(payer, groupId)).toEqual({
                    url: 'https://polar.test/checkout',
                });
            } finally {
                spy.mockRestore();
            }
            // Written before Polar was asked: the family's (no pooling family), settled.
            expect(endingAtRevoke).toMatchObject({
                userId: groupId,
                groupId: null,
                outcome: 'settled',
                revokedAt: null,
            });
            expect(callsTo('subscriptions.revoke')).toEqual([
                `subscriptions.revoke:${subscription.id}`,
            ]);
            expect(polar.calls.indexOf(`subscriptions.revoke:${subscription.id}`)).toBeLessThan(
                polar.calls.indexOf('checkouts.create'),
            );
            expect(subscription.ended_at).toBeTruthy();
            expect(
                (await billingRepository.getGroupSubscription(subscription.id))?.endedAt,
            ).not.toBeNull();
            expect((await billingRepository.getPlanEnding(subscription.id))?.revokedAt).not.toBe(
                null,
            );
            // The checkout order paid for a period the family had: never refunded.
            expect(
                (await billingRepository.getPlanRefund(`order_create_${subscription.id}`))?.status,
            ).toBe('none');
            expect(refundsMade()).toEqual([]);
        },
    );

    test('without the person’s confirmation nothing is ended: the checkout is refused with the words to confirm', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('paused');
        await expect(
            billing.startGroupCheckout(payer, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            code: 'ends-lapsed',
            message:
                'This ends the family’s Family Pro plan now, even if you don’t finish the checkout.',
        });
        // Read only: nothing written at Polar, nothing ended.
        expect(
            polar.calls.filter(
                (call) =>
                    !call.startsWith('subscriptions.get') &&
                    !call.startsWith('subscriptions.list') &&
                    !call.startsWith('products.'),
            ),
        ).toEqual([]);
        expect(subscription.ended_at).toBeNull();
        expect(await billingRepository.getPlanEnding(subscription.id)).toBeNull();
    });

    test('the lapsed plan is ended before the takeover changes anything at Polar; a takeover that then fails leaves it ended, as the dialog said', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        const heir = await createTestAccount();
        await setTestMember({ groupId, userId: heir.userId, state: 'active', roles: ['billing'] });
        const spy = vi
            .spyOn(fakeClient.customers.members, 'createExternal')
            .mockRejectedValueOnce(new PolarClientError(503, { error: 'ServiceUnavailable' }));
        try {
            await expect(checkout(userOf(heir), groupId)).rejects.toMatchObject({ status: 503 });
        } finally {
            spy.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        expect(subscription.ended_at).toBeTruthy();
        // The payer is unchanged, here and at Polar; no checkout.
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(payer.id);
        expect(polar.customers.get(`group:${groupId}`)!.members).toEqual([payer.id]);
        expect(callsTo('checkouts.create')).toEqual([]);
    });

    test.each([
        ['locked', { status: 409, error: 'SubscriptionLocked' }],
        ['refused', { status: 422, error: 'HTTPValidationError' }],
        ['unavailable', { status: 503, error: 'ServiceUnavailable' }],
    ] as const)(
        'a revoke %s at Polar leaves the payer the payer, with the plan still on their card for their own leave and deletion',
        async (_kind, refusal) => {
            const { payer, groupId, subscription } = await lapsedFamily('paused');
            const heir = await createTestAccount();
            await setTestMember({
                groupId,
                userId: heir.userId,
                state: 'active',
                roles: ['billing'],
            });
            polar.revokeRefusals.set(subscription.id, refusal);
            const error = vi.spyOn(log, 'error').mockImplementation(() => {});
            try {
                await expect(checkout(userOf(heir), groupId)).rejects.toBeTruthy();
                // Every refusal is logged once at error level with the plan (a locked one with
                // Polar's reason), and listed for operators.
                const logged = error.mock.calls
                    .map(([entry]) => entry as { message?: string; billing?: object })
                    .filter((entry) => entry.message?.startsWith('A lapsed family plan'));
                expect(logged).toEqual([
                    expect.objectContaining({
                        message:
                            _kind === 'locked'
                                ? 'A lapsed family plan could not be revoked: Polar says it is locked'
                                : 'A lapsed family plan could not be revoked',
                        billing: expect.objectContaining({ subscription: subscription.id }),
                    }),
                ]);
            } finally {
                error.mockRestore();
            }
            expect(callsTo('members.')).toEqual([]);
            expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(payer.id);
            expect(await billingRepository.listLapsedRevokeRefusals()).toEqual([
                expect.objectContaining({ subscriptionId: subscription.id }),
            ]);
            // Still theirs: their deletion still sees it, and asks to end it first.
            polar.revokeRefusals.delete(subscription.id);
            await billing.revokeForDeletion(payer.id);
            expect(subscription.ended_at).toBeTruthy();
            expect(await billingRepository.listLapsedRevokeRefusals()).toEqual([]);
        },
    );

    test('a period Polar shows paid, or the job holding the ending, leaves the payer the payer too', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        const heir = await createTestAccount();
        await setTestMember({ groupId, userId: heir.userId, state: 'active', roles: ['billing'] });
        addPaidOrder(subscription, 'order_paid', subscription.current_period_start);
        const quiet = [vi.spyOn(log, 'warn'), vi.spyOn(log, 'error')].map((spy) =>
            spy.mockImplementation(() => {}),
        );
        try {
            await expect(checkout(userOf(heir), groupId)).rejects.toMatchObject({ status: 409 });
            polar.orders = polar.orders.filter((order) => order.id !== 'order_paid');
            polar.revokeTimesOut = true;
            await expect(checkout(userOf(heir), groupId)).rejects.toMatchObject({ status: 503 });
            expect(
                await billingRepository.takePlanEndingLease(subscription.id, 'a-job', 60_000),
            ).toBe(true);
            await expect(checkout(userOf(heir), groupId)).rejects.toMatchObject({ status: 409 });
        } finally {
            for (const spy of quiet) spy.mockRestore();
        }
        expect(callsTo('members.')).toEqual([]);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(payer.id);
    });

    test('every plan found must be among those confirmed: another one since the page loaded is asked about again', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        await expect(
            billing.startGroupCheckout(payer, groupId, {
                productId: PRO_FAMILY,
                endLapsed: ['sub_not_this_family'],
            }),
        ).rejects.toMatchObject({ status: 409, code: 'ends-lapsed' });
        // A second lapsed plan the page didn't show (its delivery lost): asked about, not ended.
        familySubscription(groupId, {
            id: 'sub_second',
            status: 'paused',
            product_id: PRO_FAMILY,
        });
        await expect(
            billing.startGroupCheckout(payer, groupId, {
                productId: PRO_FAMILY,
                endLapsed: [subscription.id],
            }),
        ).rejects.toMatchObject({ status: 409, code: 'ends-lapsed' });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        // The lookup wrote it to the mirror, so the page's summary now names both.
        expect(
            (await priced(billing.getGroupBilling(payer, groupId))).lapsedPlan?.ids.sort(),
        ).toEqual(['sub_second', subscription.id].sort());
        // One the page still shows that has gone since is no matter.
        await billing.startGroupCheckout(payer, groupId, {
            productId: PRO_FAMILY,
            endLapsed: [subscription.id, 'sub_second', 'sub_gone_since'],
        });
        expect(callsTo('subscriptions.revoke').sort()).toEqual(
            [`subscriptions.revoke:${subscription.id}`, 'subscriptions.revoke:sub_second'].sort(),
        );
    });

    test('a lapsed plan whose product HushOS can’t read is named, ended once confirmed, and a payment on it afterwards is refunded as the family’s', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        // An archived product, its plan unpaid, its delivery lost.
        const unread = familySubscription(groupId, {
            id: 'sub_unread',
            status: 'unpaid',
            product_id: 'prod_archived',
        });
        await expect(checkout(payer, groupId)).rejects.toMatchObject({ code: 'ends-lapsed' });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        // Written to the mirror by the lookup: the page names it, so the next confirm ends it.
        expect(
            (await priced(billing.getGroupBilling(payer, groupId))).lapsedPlan?.ids.sort(),
        ).toEqual(['sub_unread', subscription.id].sort());
        // Named neutrally, never by Polar's product id.
        const unreadOnly = await familyOnPlan({ product: PRO_FAMILY });
        unreadOnly.subscription.status = 'canceled';
        unreadOnly.subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(unreadOnly.groupId);
        familySubscription(unreadOnly.groupId, {
            id: 'sub_unread_only',
            status: 'paused',
            product_id: 'prod_archived',
        });
        await expect(checkout(unreadOnly.payer, unreadOnly.groupId)).rejects.toMatchObject({
            code: 'ends-lapsed',
        });
        expect(
            (await priced(billing.getGroupBilling(unreadOnly.payer, unreadOnly.groupId))).lapsedPlan
                ?.productName,
        ).toBe('Family plan');
        await checkout(payer, groupId);
        expect(callsTo('subscriptions.revoke').sort()).toEqual(
            ['subscriptions.revoke:sub_unread', `subscriptions.revoke:${subscription.id}`].sort(),
        );
        expect(await billingRepository.familyPlanOf('sub_unread')).toBeTruthy();
        // A payment Polar takes on it afterwards: the family's, refunded whole by the job.
        addPaidOrder(unread, 'order_unread');
        await deliverFamilyPaid(groupId, 'sub_unread', 'order_unread');
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_unread', 999]]);
        // Ended at Polar, so the next reconcile leaves the page with nothing lapsed.
        await billing.reconcileGroup(groupId);
        expect((await priced(billing.getGroupBilling(payer, groupId))).lapsedPlan).toBeNull();
    });

    test('a past-due plan the mirror missed is the family’s plan: the checkout is refused, nothing ended, and the plan written to the mirror', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        // Paid in another tab, and past due since: Polar's state doesn't list it.
        familySubscription(groupId, {
            id: 'sub_pastdue',
            status: 'past_due',
            product_id: PRO_FAMILY,
        });
        await expect(checkout(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message: 'This family already has a plan.',
        });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(subscription.ended_at).toBeNull();
        expect(callsTo('checkouts.create')).toEqual([]);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_pastdue');
    });

    test('a refused plan that turns live again leaves the operators’ list', async () => {
        const { groupId, subscription } = await lapsedFamily('paused');
        const heir = await createTestAccount();
        await setTestMember({ groupId, userId: heir.userId, state: 'active', roles: ['billing'] });
        polar.revokeRefusals.set(subscription.id, { status: 422, error: 'HTTPValidationError' });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await expect(checkout(userOf(heir), groupId)).rejects.toBeTruthy();
        } finally {
            error.mockRestore();
        }
        expect(await billingRepository.listLapsedRevokeRefusals()).toEqual([
            expect.objectContaining({ subscriptionId: subscription.id }),
        ]);
        // Resumed by its payer: a live plan, never one for an operator to revoke.
        subscription.status = 'active';
        await billing.reconcileGroup(groupId);
        expect(await billingRepository.listLapsedRevokeRefusals()).toEqual([]);
    });

    test('a plan resumed while the deletion ends it keeps the account: refused, the plan running and its payer kept', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('paused');
        // Resumed in the portal just as the revoke reads the plan's orders.
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const spy = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementationOnce(async (query: Parameters<typeof original>[0]) => {
                subscription.status = 'active';
                return original(query);
            });
        try {
            await expect(billing.revokeForDeletion(payer.id)).rejects.toMatchObject({
                status: 409,
                message:
                    'You pay for the family’s plan. Cancel it on the family’s page at hushos.com first, or contact support. Your account wasn’t deleted.',
            });
        } finally {
            spy.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(payer.id);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.status).toBe('active');
    });

    test('a payer whose plan was paid again a moment ago can’t delete their account: it runs, on their card', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('paused');
        // Resumed in the portal; the delivery hasn't arrived.
        subscription.status = 'active';
        await expect(billing.revokeForDeletion(payer.id)).rejects.toMatchObject({
            status: 409,
            message:
                'You pay for the family’s plan. Cancel it on the family’s page at hushos.com first, or contact support. Your account wasn’t deleted.',
        });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(subscription.ended_at).toBeNull();
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(payer.id);
    });

    test('Polar refusing to list the family’s plans (a token without the scope) refuses the checkout as unavailable, and says it at error level', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('paused');
        polar.listFailure = 401;
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await expect(checkout(payer, groupId)).rejects.toMatchObject({ status: 503 });
            expect(error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message:
                        'Polar refused to read a family’s plans; checkouts, leaves and removals wait',
                    billing: expect.objectContaining({ group: groupId, status: 401 }),
                }),
            );
        } finally {
            error.mockRestore();
            polar.listFailure = null;
        }
        expect(subscription.ended_at).toBeNull();
    });

    test('a live plan on a product HushOS can’t read never becomes the family’s plan', async () => {
        const { groupId, subscription, payer } = await familyOnPlan({ product: PRO_FAMILY });
        const seats = (await groupsRepository.getGroupRow(groupId))?.seatLimit;
        // Made in Polar's dashboard on an archived product, running longer than the family's.
        familySubscription(groupId, {
            id: 'sub_unread_live',
            product_id: 'prod_archived',
            current_period_end: new Date(Date.now() + 300 * DAY).toISOString(),
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await billing.reconcileGroup(groupId);
        } finally {
            warn.mockRestore();
        }
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
        expect((await groupsRepository.getGroupRow(groupId))?.seatLimit).toBe(seats);
        // Recorded, as a plan that can charge, but never the family's plan nor its payer's.
        expect(await billingRepository.getGroupSubscription('sub_unread_live')).toMatchObject({
            status: 'active',
            productName: 'prod_archived',
        });
        // With the family's own plan ended, it alone is still no plan of the family's, and its
        // payer pays for nothing HushOS can give.
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        const quiet = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await billing.reconcileGroup(groupId);
        } finally {
            quiet.mockRestore();
        }
        expect(await billingRepository.getLiveGroupSubscription(groupId)).toBeNull();
        expect(await billingRepository.listGroupsPaidBy(payer.id)).toEqual([]);
    });

    test('a member’s glance names the lapsed plan without its ids, and says whether they pay for it', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('paused');
        const plain = await createTestAccount();
        await setTestMember({ groupId, userId: plain.userId, state: 'active', roles: [] });
        expect((await billing.getGroupBilling(userOf(plain), groupId)).lapsedPlan).toEqual({
            productName: 'Family Pro (monthly)',
            standing: 'paused',
            youPay: false,
        });
        // The payer whose `billing` was taken still pays: their glance says so, with the ids
        // their Leave confirms it by.
        await setTestMember({ groupId, userId: payer.id, state: 'active', roles: [] });
        expect((await billing.getGroupBilling(payer, groupId)).lapsedPlan).toEqual({
            productName: 'Family Pro (monthly)',
            standing: 'paused',
            youPay: true,
            ids: [subscription.id],
        });
    });

    test('an incomplete plan less than a day old is said to be waiting even before anyone confirms anything', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('incomplete');
        subscription.created_at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        await expect(
            billing.startGroupCheckout(payer, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            message:
                'A checkout for the family’s Family Pro plan is waiting for the bank. Finish it, or try again tomorrow.',
        });
    });

    test('a plan paid into past due while the checkout ends it is the family’s plan: no second checkout', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        // Paid in the portal just after HushOS read it: past due (Polar retrying a renewal),
        // which the customer state doesn't list.
        polar.afterGet = () => {
            subscription.status = 'past_due';
        };
        await expect(checkout(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message: 'This family already has a plan.',
        });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(callsTo('checkouts.create')).toEqual([]);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.status).toBe(
            'past_due',
        );
    });

    test('a lapsed plan on a product HushOS can’t read that goes past due as its revoke reads it: no second checkout, no new payer', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        // An archived product, unpaid, found by the lookup (Polar's list), written to the mirror.
        const unread = familySubscription(groupId, {
            id: 'sub_unread_pd',
            status: 'unpaid',
            product_id: 'prod_archived',
        });
        await expect(checkout(payer, groupId)).rejects.toMatchObject({ code: 'ends-lapsed' });
        const heir = await createTestAccount();
        await setTestMember({ groupId, userId: heir.userId, state: 'active', roles: ['billing'] });
        polar.calls = [];
        // Paid into past due just as its revoke lists its orders (Polar's state omits past due).
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const spy = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementationOnce(async (query: Parameters<typeof original>[0]) => {
                unread.status = 'past_due';
                return original(query);
            });
        try {
            await expect(checkout(userOf(heir), groupId)).rejects.toMatchObject({
                status: 409,
                message: 'This family already has a plan.',
            });
        } finally {
            spy.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(unread.ended_at).toBeNull();
        // Nobody took the family over, and no checkout was opened.
        expect(callsTo('members.')).toEqual([]);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(payer.id);
        expect(callsTo('checkouts.create')).toEqual([]);
    });

    test('a commission held back by an order.paid that raced the paid-orders snapshot is granted, once, when the order is kept', async () => {
        await growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
        const { payer, groupId, subscription } = await lapsedFamily('paused');
        // An order from the family's own time, paid with the creator's code; its delivery late.
        addPaidOrder(subscription, 'order_earlier', new Date(Date.now() - 20 * DAY).toISOString());
        polar.orders.at(-1)!.discount_id = 'disc_creator25';
        // It lands after the ending is written and before the snapshot of paid orders.
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const spy = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementationOnce(async (query: Parameters<typeof original>[0]) => {
                await deliverFamilyPaid(groupId, subscription.id, 'order_earlier');
                return original(query);
            });
        try {
            await checkout(payer, groupId);
        } finally {
            spy.mockRestore();
        }
        // Kept (paid before the revoke), and its commission granted, once, however often run.
        expect((await billingRepository.getPlanRefund('order_earlier'))?.status).toBe('none');
        await runQueued(0);
        await runQueued(0);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
        expect(refundsMade()).toEqual([]);
    });

    test('an incomplete plan less than a day old is a checkout still waiting on the bank: never ended, and said so', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('incomplete');
        subscription.created_at = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
        await expect(checkout(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message:
                'A checkout for the family’s Family Pro plan is waiting for the bank. Finish it, or try again tomorrow.',
        });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(callsTo('members.')).toEqual([]);
        expect(subscription.ended_at).toBeNull();
        // A day on, abandoned: ended as any other.
        subscription.created_at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
        await checkout(payer, groupId);
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
    });

    test.each(['paused', 'unpaid'])(
        'deleting the payer’s account revokes the family’s %s plan first, so it can’t charge their card once they’re gone',
        async (status) => {
            const { payer, groupId, subscription } = await lapsedFamily(status);
            expect(await billing.revokeForDeletion(payer.id)).toBe(true);
            expect(callsTo('subscriptions.revoke')).toEqual([
                `subscriptions.revoke:${subscription.id}`,
            ]);
            expect(await billingRepository.getPlanEnding(subscription.id)).toMatchObject({
                userId: groupId,
                revokedAt: expect.any(Date),
            });
        },
    );

    test.each([
        ['ended', { status: 'canceled', ended_at: '2026-12-30T09:00:00.000Z' }],
        ['came back, set to end', { status: 'active', cancel_at_period_end: true }],
    ])(
        'a family plan that %s by itself as the deletion looked at it isn’t said to have been stopped',
        async (_how, now) => {
            const { payer, subscription } = await lapsedFamily('paused');
            const original = fakeClient.orders.list.bind(fakeClient.orders);
            const spy = vi
                .spyOn(fakeClient.orders, 'list')
                .mockImplementationOnce(async (query: Parameters<typeof original>[0]) => {
                    Object.assign(subscription, now);
                    return original(query);
                });
            try {
                expect(await billing.revokeForDeletion(payer.id)).toBe(false);
            } finally {
                spy.mockRestore();
            }
            expect(callsTo('subscriptions.revoke')).toEqual([]);
        },
    );

    test('a family plan Polar won’t revoke stops the payer’s deletion, with words', async () => {
        const { payer, subscription } = await lapsedFamily('paused');
        polar.revokeRefusals.set(subscription.id, { status: 409, error: 'SubscriptionLocked' });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await expect(billing.revokeForDeletion(payer.id)).rejects.toMatchObject({
                status: 409,
                message:
                    'The family’s Family Pro plan is still changing, so it can’t be ended yet. Try again later, or contact support. Your account wasn’t deleted.',
            });
        } finally {
            error.mockRestore();
        }
        expect(subscription.ended_at).toBeNull();
    });

    test('a plan Polar holds that HushOS never heard of is found in Polar’s list and revoked', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        // A first checkout of a new plan that never went through, its delivery lost.
        const ghost = familySubscription(groupId, {
            id: 'sub_ghost',
            status: 'incomplete',
            product_id: PRO_FAMILY,
        });
        polar.calls = [];
        // The page didn't know of it: asked about first (the lookup writes it to the mirror).
        await expect(checkout(payer, groupId)).rejects.toMatchObject({ code: 'ends-lapsed' });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        await checkout(payer, groupId);
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_ghost']);
        expect(ghost.ended_at).toBeTruthy();
        // Written to the mirror, so the refund job and the operator pages know it as the family's.
        expect(await billingRepository.familyPlanOf('sub_ghost')).toEqual({ groupId });
        expect(callsTo('checkouts.create')).toHaveLength(1);
    });

    test('Polar’s state listing a lapsed plan as active (the docs’ looser reading) refuses no checkout and no new payer', async () => {
        polar.stateListsLapsed = true;
        const { groupId, subscription } = await lapsedFamily('unpaid');
        const heir = await createTestAccount();
        await setTestMember({ groupId, userId: heir.userId, state: 'active', roles: ['billing'] });
        await checkout(userOf(heir), groupId);
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(heir.userId);
        expect(callsTo('checkouts.create')).toHaveLength(1);
    });

    test('a plan that has turned live again (paid in the portal just now) is kept, and the checkout refused', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        subscription.status = 'active';
        await expect(checkout(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message: 'This family already has a plan.',
        });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(callsTo('checkouts.create')).toEqual([]);
        // Not set out to end at all: no ending is written for a plan that runs.
        expect(await billingRepository.getPlanEnding(subscription.id)).toBeNull();
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
    });

    test('a payment between HushOS’s first read and its paid-orders list keeps the plan, never revoked with it counted as used', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        polar.afterGet = () => {
            subscription.status = 'active';
            addPaidOrder(subscription, 'order_paid');
        };
        await expect(checkout(payer, groupId)).rejects.toMatchObject({ status: 409 });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(callsTo('checkouts.create')).toEqual([]);
        expect((await billingRepository.getPlanEnding(subscription.id))?.outcome).toBe('dropped');
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
    });

    test('an unpaid plan with its period’s order paid is kept, and the checkout says so', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        addPaidOrder(subscription, 'order_paid', subscription.current_period_start);
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(checkout(payer, groupId)).rejects.toMatchObject({
                status: 409,
                message:
                    'There’s a payment for the family’s Family Pro plan this period, so it can’t be ended. Whoever pays can update the card in Card and invoices, or contact support.',
            });
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'A lapsed family plan has a payment for its period; not revoked',
                }),
            );
        } finally {
            warn.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(callsTo('checkouts.create')).toEqual([]);
        expect(subscription.ended_at).toBeNull();
    });

    test('a plan Polar has locked refuses the checkout with words, and tells operators', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        polar.revokeRefusals.set(subscription.id, { status: 409, error: 'SubscriptionLocked' });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await expect(checkout(payer, groupId)).rejects.toMatchObject({
                status: 409,
                message:
                    'The family’s Family Pro plan is still changing, so it can’t be ended yet. Try again later, or contact support.',
            });
            expect(error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'A lapsed family plan could not be revoked: Polar says it is locked',
                    billing: expect.objectContaining({ group: groupId }),
                }),
            );
        } finally {
            error.mockRestore();
        }
        expect(callsTo('checkouts.create')).toEqual([]);
        // A refusal changed nothing at Polar: the plan stays the family's, its ending dropped.
        expect((await billingRepository.getPlanEnding(subscription.id))?.outcome).toBe('dropped');
        expect(await billingRepository.getGroupSubscription(subscription.id)).toMatchObject({
            status: 'unpaid',
            endedAt: null,
        });
    });

    test('any other refusal of the revoke stops the checkout and leaves the plan the family’s', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('incomplete');
        polar.revokeRefusals.set(subscription.id, { status: 422, error: 'HTTPValidationError' });
        await expect(checkout(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message:
                'The family’s Family Pro plan couldn’t be ended, so no new plan was started. Contact support.',
        });
        expect(callsTo('checkouts.create')).toEqual([]);
        expect((await billingRepository.getPlanEnding(subscription.id))?.outcome).toBe('dropped');
        expect(await billingRepository.getGroupSubscription(subscription.id)).toMatchObject({
            status: 'incomplete',
            endedAt: null,
        });
    });

    test('a checkout while the plan-ending job holds the ending is refused, and revokes nothing', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        polar.revokeTimesOut = true;
        await expect(checkout(payer, groupId)).rejects.toMatchObject({ status: 503 });
        expect(await billingRepository.takePlanEndingLease(subscription.id, 'a-job', 60_000)).toBe(
            true,
        );
        polar.calls = [];
        await expect(checkout(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message:
                'The family’s old Family Pro plan is still ending. Try again in a few minutes.',
        });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(callsTo('checkouts.create')).toEqual([]);
    });

    test('a revoke whose answer was lost keeps the ending: a payment after it is refunded whole by the family’s job, once, and earns nothing', async () => {
        await creatorWithCode();
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        polar.revokeAnswerLost = true;
        await expect(checkout(payer, groupId)).rejects.toMatchObject({ status: 503 });
        expect(callsTo('checkouts.create')).toEqual([]);
        expect(subscription.ended_at).toBeTruthy();
        expect(await billingRepository.getPlanEnding(subscription.id)).toMatchObject({
            outcome: 'settled',
            revokedAt: null,
        });
        // A dunning email answered after the revoke, with an affiliate's code on the order.
        addPaidOrder(subscription, 'order_late');
        polar.orders.at(-1)!.discount_id = 'disc_creator25';
        await deliverFamilyPaid(groupId, subscription.id, 'order_late');
        expect(endingJobs).toEqual([expect.objectContaining({ userId: groupId, groupId: null })]);
        // The first try is refused at Polar; the daily reconcile queues the family's job again.
        polar.refundRefusals = 1;
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(billing.endPersonalPlans(endingJobs[0]!)).rejects.toThrow();
            endingJobs.length = 0;
            expect(await billing.reconcilePlanEndings()).toBeGreaterThanOrEqual(1);
            expect(endingJobs.map((job) => job.userId)).toContain(groupId);
            await runQueued(0);
        } finally {
            warn.mockRestore();
        }
        expect(refundsMade()).toEqual([['order_late', 999]]);
        expect(polar.refunds[0]?.comment).toBe(
            'Paid after HushOS ended this plan, which no longer runs',
        );
        expect((await billingRepository.getPlanEnding(subscription.id))?.outcome).toBe('settled');
        // Polar delivers it again: nothing more is refunded, and still no commission.
        const before = endingJobs.length;
        await deliverFamilyPaid(groupId, subscription.id, 'order_late');
        await runQueued(before);
        expect(refundsMade()).toEqual([['order_late', 999]]);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
    });

    test('a revoke that timed out without landing: the payment that restores the plan is the family’s, and earns its commission once', async () => {
        await creatorWithCode();
        const { payer, groupId, areaIds, subscription } = await lapsedFamily('unpaid');
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(0n);
        polar.revokeTimesOut = true;
        await expect(checkout(payer, groupId)).rejects.toMatchObject({ status: 503 });
        expect(subscription.ended_at).toBeNull();
        // The payer retries the payment in the portal instead: the plan runs again.
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a');
        polar.orders.at(-1)!.discount_id = 'disc_creator25';
        await deliverFamilyPaid(groupId, subscription.id, 'order_a');
        // Held back by the delivery: the job decides.
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
        polar.calls = [];
        await runQueued(0);
        // Run for the family: no person's customer is asked for by the family's id.
        expect(polar.calls).not.toContain(`customers.getStateExternal:${groupId}`);
        expect(refundsMade()).toEqual([]);
        expect((await billingRepository.getPlanEnding(subscription.id))?.outcome).toBe('dropped');
        expect(await billingRepository.getPlanRefund('order_a')).toMatchObject({
            status: 'none',
            rewardsPending: false,
        });
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(FAMILY_POOL);
    });

    test('a late delivery of an order paid before the revoke is left alone', async () => {
        const { payer, groupId, subscription } = await lapsedFamily('unpaid');
        await checkout(payer, groupId);
        expect(subscription.ended_at).toBeTruthy();
        const order = `order_create_${subscription.id}`;
        await deliverFamilyPaid(groupId, subscription.id, order);
        expect(endingJobs).toEqual([]);
        expect((await billingRepository.getPlanRefund(order))?.status).toBe('none');
        expect(refundsMade()).toEqual([]);
    });

    test.each([
        ['unpaid', 'payment-failed'],
        ['incomplete', 'payment-failed'],
        ['paused', 'paused'],
    ] as const)(
        'while no plan is live, a %s plan is named to managers and members, and goes once it is revoked',
        async (status, standing) => {
            const { payer, groupId, others } = await familyOnPlan({
                product: PRO_FAMILY,
                members: 1,
            });
            const member = userOf(others[0]!);
            polar.subscriptions.get(`sub_${groupId.slice(0, 8)}`)!.status = status;
            await billing.reconcileGroup(groupId);
            const managed = await priced(billing.getGroupBilling(payer, groupId));
            expect(managed).toMatchObject({
                subscription: null,
                lapsedPlan: { productName: 'Family Pro (monthly)', standing },
                storage: { quotaBytes: '0' },
            });
            expect(await billing.getGroupBilling(member, groupId)).toMatchObject({
                view: 'member',
                hasPlan: false,
                lapsedPlan: { productName: 'Family Pro (monthly)', standing },
            });
            await checkout(payer, groupId);
            expect((await priced(billing.getGroupBilling(payer, groupId))).lapsedPlan).toBeNull();
        },
    );
});

/*
 * A plan of a family HushOS has deleted (dissolved, then purged) that Polar bills again:
 * reinstated or resumed after it ended. Nothing it charges for exists, so it is revoked,
 * logged, listed for operators, and what it took after the family's plans had ended is
 * refunded whole by the plan-ending job run for the family's id.
 */
describe('a deleted family’s plan billing again', () => {
    /* A family whose plan ended two days ago, dissolved and purged; Polar still has its customer. */
    async function purgedFamily() {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        family.subscription.status = 'canceled';
        family.subscription.ended_at = new Date(Date.now() - 2 * DAY).toISOString();
        await billing.reconcileGroup(family.groupId);
        expect(await groupsRepository.leaveGroup(family.groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${family.groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${family.groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
        expect(await groupsRepository.getGroupRow(family.groupId)).toBeNull();
        polar.calls = [];
        endingJobs.length = 0;
        cancelJobs.length = 0;
        return family;
    }
    let currentGroup = '';
    const groupId_ = () => currentGroup;
    /* As purgedFamily, with more of the family's plans made at Polar (by `more`) before the purge. */
    async function purgedFamilyWith(more: () => void) {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        currentGroup = family.groupId;
        more();
        family.subscription.status = 'canceled';
        family.subscription.ended_at = new Date(Date.now() - 10 * DAY).toISOString();
        await billing.reconcileGroup(family.groupId);
        expect(await groupsRepository.leaveGroup(family.groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${family.groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${family.groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
        polar.calls = [];
        endingJobs.length = 0;
        cancelJobs.length = 0;
        return family;
    }
    const creatorWithCode = () =>
        growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
    /* Polar brings it back: active, a new period, its charge paid now. */
    function reinstate(subscription: FakeSubscription, orderId = 'order_reinstated') {
        subscription.status = 'active';
        subscription.ended_at = null;
        subscription.current_period_start = new Date().toISOString();
        subscription.current_period_end = new Date(Date.now() + 30 * DAY).toISOString();
        addPaidOrder(subscription, orderId);
    }
    const stateChanged = (groupId: string) =>
        signedWebhook({
            type: 'customer.state_changed',
            data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
        });
    async function deliver(request: Promise<Request>) {
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            expect((await billing.handleWebhook(await request)).status).toBe(200);
            return error.mock.calls.map(([entry]) => (entry as { message: string }).message);
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
    }
    const listed = async () =>
        (await billingRepository.listOrphanedPlans()).map((row) => ({
            subscriptionId: row.subscriptionId,
            revoked: row.revokedAt !== null,
            refunded: row.refunded,
            toRefund: row.toRefund,
            outcome: row.outcome,
        }));

    test('reinstated: the next delivery revokes it and logs it, and the family’s job refunds its charge whole, once', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        const errors = await deliver(stateChanged(groupId));
        expect(errors).toContain(
            'A deleted family’s plan is billing again: revoked, and what it took refunded',
        );
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        expect(subscription.ended_at).toBeTruthy();
        expect(await listed()).toEqual([
            {
                subscriptionId: subscription.id,
                revoked: true,
                refunded: 0,
                toRefund: 1,
                outcome: null,
            },
        ]);
        // The family's own job, keyed by its id.
        expect(endingJobs).toEqual([expect.objectContaining({ userId: groupId, groupId: null })]);
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect(polar.refunds[0]?.comment).toBe(
            'Paid after HushOS ended this plan, which no longer runs',
        );
        // What the family paid before its plans ended was used: never refunded.
        expect(
            (await billingRepository.getPlanRefund(`order_create_${subscription.id}`))?.status,
        ).toBe('none');
        expect(await listed()).toEqual([
            {
                subscriptionId: subscription.id,
                revoked: true,
                refunded: 999,
                toRefund: 0,
                outcome: 'settled',
            },
        ]);
        // The charge's own delivery, and a redelivery: nothing more.
        const before = endingJobs.length;
        for (let i = 0; i < 2; i++)
            await deliver(
                signedWebhook({
                    type: 'order.paid',
                    data: {
                        id: 'order_reinstated',
                        subscription_id: subscription.id,
                        currency: 'usd',
                        net_amount: 999,
                        customer: { external_id: `group:${groupId}` },
                    },
                }),
            );
        await runQueued(before);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect(callsTo('subscriptions.revoke')).toHaveLength(1);
    });

    test('the daily reconcile finds it without a delivery, and costs one read a deleted family otherwise', async () => {
        const { groupId, subscription } = await purgedFamily();
        // The daily reconcile reads every family customer HushOS made, deleted ones included.
        expect(await billingRepository.listGroupCustomerIds('polar')).toContain(groupId);
        await billing.reconcileGroup(groupId);
        expect(polar.calls).toEqual([`customers.getStateExternal:group:${groupId}`]);
        reinstate(subscription);
        polar.calls = [];
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await billing.reconcileGroup(groupId);
        } finally {
            error.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
    });

    test('a revoke Polar refuses is never given up: listed as not revoked, then revoked by the job, and the charge refunded', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        polar.revokeRefusals.set(subscription.id, { status: 409, error: 'SubscriptionLocked' });
        const errors = await deliver(stateChanged(groupId));
        expect(errors).toContain('A deleted family’s plan could not be revoked; tried again');
        expect(subscription.ended_at).toBeNull();
        expect(await listed()).toEqual([
            expect.objectContaining({ subscriptionId: subscription.id, revoked: false }),
        ]);
        // The job finds it still billing: it revokes rather than give it back, and fails until it can.
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await expect(billing.endPersonalPlans(endingJobs[0]!)).rejects.toBeTruthy();
            expect(await billingRepository.getPlanEnding(subscription.id)).toMatchObject({
                outcome: null,
                revokedAt: null,
            });
            expect(refundsMade()).toEqual([]);
            polar.revokeRefusals.delete(subscription.id);
            await billing.endPersonalPlans(endingJobs[0]!);
        } finally {
            warn.mockRestore();
            error.mockRestore();
        }
        expect(subscription.ended_at).toBeTruthy();
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect((await billingRepository.getPlanRefund('order_reinstated'))?.rewardsPending).toBe(
            false,
        );
    });

    test('a refused revoke with nothing to refund is asked again by the daily reconcile, even once the plan has gone past due', async () => {
        const { groupId, subscription } = await purgedFamily();
        // Reinstated without a charge (the period it had, given back).
        subscription.status = 'active';
        subscription.ended_at = null;
        polar.revokeRefusals.set(subscription.id, { status: 409, error: 'SubscriptionLocked' });
        await deliver(stateChanged(groupId));
        expect(subscription.ended_at).toBeNull();
        // Nothing paid after its end: nothing to refund (no ending opened for a refund).
        expect((await billingRepository.getPlanEnding(subscription.id))?.outcome).toBe('settled');
        // Its renewal fails: past due, out of the customer state; no delivery reaches HushOS.
        subscription.status = 'past_due';
        polar.revokeRefusals.delete(subscription.id);
        polar.calls = [];
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await billing.reconcileGroup(groupId);
        } finally {
            error.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        expect(subscription.ended_at).toBeTruthy();
        // Ended: the next daily reconcile reads nothing more than the customer's state.
        polar.calls = [];
        await billing.reconcileGroup(groupId);
        expect(polar.calls).toEqual([`customers.getStateExternal:group:${groupId}`]);
    });

    test('a revoke whose answer was lost is refunded once Polar shows the plan ended', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        polar.revokeAnswerLost = true;
        await deliver(stateChanged(groupId));
        expect(subscription.ended_at).toBeTruthy();
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect(callsTo('subscriptions.revoke')).toHaveLength(1);
    });

    test('reinstated a second time after HushOS revoked it: revoked again, the new charge refunded, the first not twice', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        await deliver(stateChanged(groupId));
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        reinstate(subscription, 'order_again');
        const before = endingJobs.length;
        await deliver(stateChanged(groupId));
        await runQueued(before);
        expect(callsTo('subscriptions.revoke')).toHaveLength(2);
        expect(refundsMade()).toEqual([
            ['order_reinstated', 999],
            ['order_again', 999],
        ]);
    });

    test('reinstated again with the second revoke refused: the job revokes it before refunding, never refunds a plan still billing', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        await deliver(stateChanged(groupId));
        await runQueued(0);
        reinstate(subscription, 'order_again');
        polar.revokeRefusals.set(subscription.id, { status: 409, error: 'SubscriptionLocked' });
        const before = endingJobs.length;
        await deliver(stateChanged(groupId));
        expect(subscription.ended_at).toBeNull();
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await expect(billing.endPersonalPlans(endingJobs[before]!)).rejects.toBeTruthy();
            // Still billing: nothing of the new charge is refunded yet.
            expect(refundsMade()).toEqual([['order_reinstated', 999]]);
            polar.revokeRefusals.delete(subscription.id);
            await billing.endPersonalPlans(endingJobs[before]!);
        } finally {
            warn.mockRestore();
            error.mockRestore();
        }
        expect(subscription.ended_at).toBeTruthy();
        expect(refundsMade()).toEqual([
            ['order_reinstated', 999],
            ['order_again', 999],
        ]);
    });

    test('each plan is refunded from its own end: another plan’s earlier or later end changes nothing', async () => {
        const { groupId, subscription } = await purgedFamilyWith(() => {
            // Plan A ended long before; plan C, a later one, ended yesterday.
            familySubscription(groupId_(), {
                id: 'sub_a',
                status: 'canceled',
                ended_at: new Date(Date.now() - 120 * DAY).toISOString(),
                product_id: PRO_FAMILY,
            });
            familySubscription(groupId_(), {
                id: 'sub_c',
                status: 'canceled',
                ended_at: new Date(Date.now() - DAY).toISOString(),
                product_id: PRO_FAMILY,
            });
        });
        // B (the family's plan) ended ten days ago. Its period before that was used; a charge five
        // days ago (after its end) and today's reinstatement charge bought nothing.
        addPaidOrder(subscription, 'order_used', new Date(Date.now() - 40 * DAY).toISOString());
        reinstate(subscription, 'order_now');
        addPaidOrder(subscription, 'order_after', new Date(Date.now() - 5 * DAY).toISOString());
        await deliver(stateChanged(groupId));
        await runQueued(0);
        expect(refundsMade().sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
            ['order_after', 999],
            ['order_now', 999],
        ]);
        expect((await billingRepository.getPlanRefund('order_used'))?.status).toBe('none');
    });

    test('a plan the mirror never held has every payment refunded: HushOS gave nothing for it', async () => {
        const { groupId } = await purgedFamily();
        const unknown = familySubscription(groupId, { id: 'sub_unknown', product_id: PRO_FAMILY });
        // Made at Polar after the family was gone (no checkout HushOS saw): only its own charges.
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_unknown',
        );
        addPaidOrder(unknown, 'order_unknown_old', new Date(Date.now() - 40 * DAY).toISOString());
        addPaidOrder(unknown, 'order_unknown_now');
        await deliver(stateChanged(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_unknown']);
        await runQueued(0);
        expect(refundsMade().sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
            ['order_unknown_now', 999],
            ['order_unknown_old', 999],
        ]);
        // Stored with the ending, never recomputed from rows the run itself writes.
        expect((await billingRepository.getPlanEnding('sub_unknown'))?.paidAfter).toEqual(
            new Date(0),
        );
    });

    test('a plan reinstated into past due is found by its own delivery, though Polar’s state doesn’t list it', async () => {
        await creatorWithCode();
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        subscription.status = 'past_due';
        polar.orders.at(-1)!.discount_id = 'disc_creator25';
        // Its first delivery is the charge's own: the ending is written before the order is noted.
        await deliver(
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_reinstated',
                    subscription_id: subscription.id,
                    currency: 'usd',
                    net_amount: 999,
                    discount_id: 'disc_creator25',
                    customer: { external_id: `group:${groupId}` },
                },
            }),
        );
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        // Refunded whole, so no commission, at the delivery or after.
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
    });

    test('a delivery naming the plan finds it even when Polar’s list of the customer’s plans can’t be read', async () => {
        const { groupId, subscription } = await purgedFamily();
        subscription.status = 'past_due';
        subscription.ended_at = null;
        polar.listFailure = 404;
        await deliver(
            signedWebhook({
                type: 'subscription.updated',
                data: { id: subscription.id, customer: { external_id: `group:${groupId}` } },
            }),
        );
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
    });

    test.each([503, 429])(
        'a listing that fails with %s is best effort: the plan an order.paid names is still found and revoked',
        async (status) => {
            const { groupId, subscription } = await purgedFamily();
            reinstate(subscription);
            subscription.status = 'past_due';
            polar.listFailure = status;
            await deliver(
                signedWebhook({
                    type: 'order.paid',
                    data: {
                        id: 'order_reinstated',
                        subscription_id: subscription.id,
                        created_at: new Date().toISOString(),
                        currency: 'usd',
                        net_amount: 999,
                        customer: { external_id: `group:${groupId}` },
                    },
                }),
            );
            expect(callsTo('subscriptions.revoke')).toEqual([
                `subscriptions.revoke:${subscription.id}`,
            ]);
            await runQueued(0);
            expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        },
    );

    test('a deleted family’s owed list is listed again on its own path: the plan found there is revoked, and the list stays owed until it is', async () => {
        const { groupId, subscription } = await purgedFamily();
        // Reinstated straight into past due (Polar's state omits it), never mirrored; the one
        // delivery that came found Polar's list unreadable.
        const hidden = familySubscription(groupId, {
            id: 'sub_deleted_owed',
            status: 'past_due',
            product_id: PRO_FAMILY,
        });
        polar.listFailure = 503;
        await deliver(stateChanged(groupId));
        polar.listFailure = null;
        expect(await billingRepository.listUnlistedFamilies()).toEqual([
            expect.objectContaining({ groupId }),
        ]);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        const relist = async () => {
            let result: unknown;
            await quietly(async () => {
                result = await billing.relistUnlistedFamilies();
            });
            return result;
        };
        // The daily run lists it, but that plan's own read times out: still owed, not revoked.
        const original = fakeClient.subscriptions.get.bind(fakeClient.subscriptions);
        const spy = vi
            .spyOn(fakeClient.subscriptions, 'get')
            .mockImplementation(async (id: string) => {
                if (id === hidden.id) throw new PolarClientError(503, { error: 'Timeout' });
                return original(id);
            });
        try {
            expect(await relist()).toEqual({ failed: 1 });
        } finally {
            spy.mockRestore();
        }
        expect(await billingRepository.listUnlistedFamilies()).toEqual([
            expect.objectContaining({ groupId }),
        ]);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        // The next day Polar answers: revoked, no longer owed, and the old plan's end kept.
        expect(await relist()).toEqual({ failed: 0 });
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${hidden.id}`]);
        expect(hidden.ended_at).toBeTruthy();
        expect(await billingRepository.listUnlistedFamilies()).toEqual([]);
        expect(
            (await billingRepository.getGroupSubscription(subscription.id))?.endedAt,
        ).toBeTruthy();
    });

    test('a deleted family’s owed list that names no plan is no longer owed once Polar answers', async () => {
        const { groupId } = await purgedFamily();
        polar.listFailure = 503;
        await deliver(stateChanged(groupId));
        polar.listFailure = null;
        expect(await billingRepository.listUnlistedFamilies()).toEqual([
            expect.objectContaining({ groupId }),
        ]);
        let result: unknown;
        await quietly(async () => {
            result = await billing.relistUnlistedFamilies();
        });
        expect(result).toEqual({ failed: 0 });
        expect(await billingRepository.listUnlistedFamilies()).toEqual([]);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
    });

    test('a deleted family’s owed list stays owed while another run holds its plan’s ending, and is cleared once the plan is revoked', async () => {
        const { groupId, subscription } = await purgedFamily();
        // Reinstated into past due and revoked by its own delivery: an ending with its revoke.
        reinstate(subscription);
        subscription.status = 'past_due';
        await deliver(
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_reinstated',
                    subscription_id: subscription.id,
                    created_at: new Date().toISOString(),
                    currency: 'usd',
                    net_amount: 999,
                    customer: { external_id: `group:${groupId}` },
                },
            }),
        );
        expect((await billingRepository.getPlanEnding(subscription.id))?.revokedAt).toBeTruthy();
        // Polar's staff bring it back into past due (the customer state omits it), and the one
        // delivery that came found Polar's list unreadable.
        subscription.status = 'past_due';
        subscription.ended_at = null;
        polar.listFailure = 503;
        await deliver(stateChanged(groupId));
        polar.listFailure = null;
        expect(await billingRepository.listUnlistedFamilies()).toEqual([
            expect.objectContaining({ groupId }),
        ]);
        polar.calls = [];
        // Another run holds the ending: the daily relist can't revoke it, so the list stays owed.
        await rawSql(
            `update personal_plan_endings set lease_owner = 'another-run', lease_until = now() + interval '1 hour' where subscription_id = '${subscription.id}'`,
        );
        let result: unknown;
        await quietly(async () => {
            result = await billing.relistUnlistedFamilies();
        });
        expect(result).toEqual({ failed: 0 });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(await billingRepository.listUnlistedFamilies()).toEqual([
            expect.objectContaining({ groupId }),
        ]);
        // Its lease released, the next relist revokes it and clears the list.
        await rawSql(
            `update personal_plan_endings set lease_until = now() - interval '1 second' where subscription_id = '${subscription.id}'`,
        );
        await quietly(async () => {
            result = await billing.relistUnlistedFamilies();
        });
        expect(result).toEqual({ failed: 0 });
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        expect(await billingRepository.listUnlistedFamilies()).toEqual([]);
    });

    test('an order.paid naming the plan finds it with Polar’s list unreadable', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        subscription.status = 'unpaid';
        polar.listFailure = 404;
        await deliver(
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_reinstated',
                    subscription_id: subscription.id,
                    created_at: new Date().toISOString(),
                    currency: 'usd',
                    net_amount: 999,
                    customer: { external_id: `group:${groupId}` },
                },
            }),
        );
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
    });

    test('a mirror row with no end refunds from the end of its last period: what paid for the family’s time is kept', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        // Left `canceled` with no end (a partial write), its last period, which served the
        // family, ending five days ago.
        await rawSql(
            `update group_billing_subscriptions set status = 'canceled', ended_at = null, current_period_end = now() - interval '5 days', served_until = now() - interval '5 days' where id = '${subscription.id}'`,
        );
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
        // At Polar it ran on: its period's charge (before that end) and one since.
        addPaidOrder(subscription, 'order_period', new Date(Date.now() - 6 * DAY).toISOString());
        addPaidOrder(subscription, 'order_since');
        polar.calls = [];
        endingJobs.length = 0;
        await deliver(stateChanged(groupId));
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_since', 999]]);
        expect((await billingRepository.getPlanRefund('order_period'))?.status).toBe('none');
    });

    test('an order made before the cutoff and paid after the ending exists is kept, never refunded', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        await deliver(stateChanged(groupId));
        await runQueued(0);
        // An invoice from the family's own time (before the plan's end), paid only now.
        const madeBefore = new Date(Date.now() - 5 * DAY).toISOString();
        addPaidOrder(subscription, 'order_late_paid', madeBefore);
        const before = endingJobs.length;
        await deliver(
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_late_paid',
                    subscription_id: subscription.id,
                    created_at: madeBefore,
                    currency: 'usd',
                    net_amount: 999,
                    customer: { external_id: `group:${groupId}` },
                },
            }),
        );
        await runQueued(before);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect((await billingRepository.getPlanRefund('order_late_paid'))?.status).toBe('none');
    });

    test('a family purged between a delivery’s read and its write still has its billing plan revoked', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        subscription.status = 'canceled';
        subscription.ended_at = new Date(Date.now() - 2 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        reinstate(subscription);
        // The purge lands while the delivery reads the plan at Polar.
        polar.afterGet = async () => {
            expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({
                families: 1,
            });
        };
        polar.calls = [];
        endingJobs.length = 0;
        await deliver(stateChanged(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
    });

    test('a plan reinstated, charged and ended again before HushOS saw it still has its charge refunded', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await deliver(
            signedWebhook({
                type: 'subscription.revoked',
                data: { id: subscription.id, customer: { external_id: `group:${groupId}` } },
            }),
        );
        expect(await billingRepository.getPlanEnding(subscription.id)).toMatchObject({
            userId: groupId,
            revokedAt: expect.any(Date),
        });
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
    });

    test('a delivery naming no plan still finds one reinstated into past due, in Polar’s list', async () => {
        const { groupId, subscription } = await purgedFamily();
        subscription.status = 'past_due';
        subscription.ended_at = null;
        await deliver(stateChanged(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        // The daily reconcile reads no list: one state read, nothing found there.
        subscription.status = 'canceled';
        polar.calls = [];
        await billing.reconcileGroup(groupId);
        expect(callsTo('subscriptions.list')).toEqual([]);
    });

    test('a subscription.updated for a plan reinstated into past due revokes it', async () => {
        const { groupId, subscription } = await purgedFamily();
        subscription.status = 'past_due';
        subscription.ended_at = null;
        await deliver(
            signedWebhook({
                type: 'subscription.updated',
                data: { id: subscription.id, customer: { external_id: `group:${groupId}` } },
            }),
        );
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
    });

    test('an ending whose revoke answer was lost is closed from Polar’s end, and stops being read', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        polar.revokeAnswerLost = true;
        await deliver(stateChanged(groupId));
        expect((await billingRepository.getPlanEnding(subscription.id))?.revokedAt).toBeNull();
        // The next reconcile sees Polar's end, and records it.
        await billing.reconcileGroup(groupId);
        expect((await billingRepository.getPlanEnding(subscription.id))?.revokedAt).toEqual(
            new Date(subscription.ended_at!),
        );
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect(await listed()).toEqual([expect.objectContaining({ revoked: true })]);
        // From then on, one read of the customer's state a day.
        polar.calls = [];
        await billing.reconcileGroup(groupId);
        expect(polar.calls).toEqual([`customers.getStateExternal:group:${groupId}`]);
    });

    test('a run that finds the job holding the ending leaves it to the job, which revokes it', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        polar.revokeRefusals.set(subscription.id, { status: 409, error: 'SubscriptionLocked' });
        await deliver(stateChanged(groupId));
        polar.revokeRefusals.delete(subscription.id);
        expect(await billingRepository.takePlanEndingLease(subscription.id, 'a-job', 60_000)).toBe(
            true,
        );
        polar.calls = [];
        await deliver(stateChanged(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(await billingRepository.getPlanEnding(subscription.id)).toMatchObject({
            leaseOwner: 'a-job',
            revokedAt: null,
        });
    });

    test('a group customer HushOS never made is logged and never revoked', async () => {
        const stranger = randomUUID();
        polar.customers.set(`group:${stranger}`, {
            id: 'cus_stranger',
            type: 'team',
            subscriptions: [],
        });
        familySubscription(stranger, { id: 'sub_stranger', product_id: PRO_FAMILY });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            await billing.reconcileGroup(stranger);
            expect(error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Polar bills a family customer HushOS never made; left alone',
                }),
            );
        } finally {
            error.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(endingJobs).toEqual([]);
    });

    /* A plan the family never had, made on its Polar customer: `ended` once it has ended at Polar. */
    function neverHeld(groupId: string, orderAt = new Date(Date.now() - DAY).toISOString()) {
        const unknown = familySubscription(groupId, { id: 'sub_unknown', product_id: PRO_FAMILY });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_unknown',
        );
        addPaidOrder(unknown, 'order_unknown', orderAt);
        return unknown;
    }
    const failsOnce = async (run: () => Promise<unknown>) => {
        polar.ordersFail = true;
        const quiet = [vi.spyOn(log, 'warn'), vi.spyOn(log, 'error')].map((spy) =>
            spy.mockImplementation(() => {}),
        );
        try {
            await expect(run()).rejects.toBeDefined();
        } finally {
            polar.ordersFail = false;
            for (const spy of quiet) spy.mockRestore();
        }
    };
    const quietly = async (run: () => Promise<unknown>) => {
        const quiet = [vi.spyOn(log, 'warn'), vi.spyOn(log, 'error')].map((spy) =>
            spy.mockImplementation(() => {}),
        );
        try {
            await run();
        } finally {
            for (const spy of quiet) spy.mockRestore();
        }
    };

    test('a plan never held that ended at Polar with a charge: a run that fails midway and is retried still refunds it', async () => {
        const { groupId } = await purgedFamily();
        const unknown = neverHeld(groupId);
        unknown.status = 'canceled';
        unknown.ended_at = new Date().toISOString();
        const delivery = () =>
            billing.reconcileGroup(groupId, { subscriptionId: 'sub_unknown', fromDelivery: true });
        // Polar's order list fails after the run wrote the plan, ended, to the mirror.
        await failsOnce(delivery);
        expect((await billingRepository.getGroupSubscription('sub_unknown'))?.endedAt).toBeTruthy();
        await quietly(async () => {
            await delivery();
            await runQueued(0);
        });
        expect(refundsMade()).toEqual([['order_unknown', 999]]);
    });

    test('a plan never held that a run wrote to the mirror and then died on: the next run still refunds everything', async () => {
        const { groupId } = await purgedFamily();
        const unknown = neverHeld(groupId, new Date().toISOString());
        // What the first run wrote before it could write the ending (a crash, a lost connection).
        await billingRepository.recordOrphanedSubscription(groupId, {
            id: 'sub_unknown',
            productId: unknown.product_id,
            productName: 'Family Pro (monthly)',
            status: 'active',
            recurringInterval: 'month',
            amount: 999,
            currency: 'usd',
            units: 1,
            includedMembers: 1,
            quotaBytes: 0n,
            currentPeriodStart: new Date(unknown.current_period_start!),
            currentPeriodEnd: new Date(unknown.current_period_end),
            cancelAtPeriodEnd: false,
            endedAt: null,
        });
        await deliver(stateChanged(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_unknown']);
        await quietly(() => runQueued(0));
        expect((await billingRepository.getPlanEnding('sub_unknown'))?.paidAfter).toEqual(
            new Date(0),
        );
        expect(refundsMade()).toEqual([['order_unknown', 999]]);
    });

    test('a plan the family had, reinstated, charged and ended between reads: a run that fails midway and is retried refunds the charge', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        // Recorded as cancelled with no end (an earlier version), its last period ending 5 days ago.
        await rawSql(
            `update group_billing_subscriptions set status = 'canceled', ended_at = null, current_period_end = now() - interval '5 days', served_until = now() - interval '5 days' where id = '${subscription.id}'`,
        );
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
        addPaidOrder(subscription, 'order_since', new Date(Date.now() - DAY).toISOString());
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        polar.calls = [];
        endingJobs.length = 0;
        const delivery = () =>
            billing.reconcileGroup(groupId, {
                subscriptionId: subscription.id,
                fromDelivery: true,
            });
        await failsOnce(delivery);
        await quietly(async () => {
            await delivery();
            await runQueued(0);
        });
        expect(refundsMade()).toEqual([['order_since', 999]]);
    });

    /* Purges the family `groupId` (dissolved by `payerId` leaving), its folders first. */
    async function purge(groupId: string, payerId: string) {
        expect(await groupsRepository.leaveGroup(groupId, payerId)).toEqual({
            status: 'dissolved',
        });
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
    }

    test('a past-due period gave nothing: a dunning order paid after the family was deleted is refunded, though HushOS ended the plan after the period began', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        // A month that served the family, ended 10 days ago, as the reconciles saw it.
        await rawSql(
            `update group_billing_subscriptions set served_until = null where id = '${subscription.id}'`,
        );
        const periodEnd = new Date(Date.now() - 10 * DAY);
        subscription.current_period_start = new Date(periodEnd.getTime() - 30 * DAY).toISOString();
        subscription.current_period_end = periodEnd.toISOString();
        await billing.reconcileGroup(groupId);
        // The renewal failed: past due through the new period, which gives nothing.
        subscription.status = 'past_due';
        subscription.current_period_start = periodEnd.toISOString();
        subscription.current_period_end = new Date(periodEnd.getTime() + 30 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        expect(
            (await billingRepository.getGroupSubscription(subscription.id))?.servedUntil,
        ).toEqual(periodEnd);
        // HushOS ended it 2 days ago, and the family was deleted.
        subscription.status = 'canceled';
        subscription.ended_at = new Date(Date.now() - 2 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        await purge(groupId, family.payer.id);
        // The payer pays the dunning order, made when the past-due period began; Polar resumes it.
        addPaidOrder(
            subscription,
            'order_dunning',
            new Date(periodEnd.getTime() + 60_000).toISOString(),
        );
        subscription.status = 'active';
        subscription.ended_at = null;
        polar.calls = [];
        endingJobs.length = 0;
        await deliver(stateChanged(groupId));
        await quietly(() => runQueued(0));
        expect(refundsMade()).toEqual([['order_dunning', 999]]);
    });

    test('a refund owed under the family’s earlier ending stays owed when the deleted family’s plan comes back', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        // Unpaid, then revoked by the job for the dissolved family (#188), its ending the family's.
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await quietly(() => billing.cancelDissolvedPlan(groupId));
        expect(subscription.ended_at).toBeTruthy();
        // An invoice from the family's own time, paid only after the revoke: owed back, not yet
        // worked (its job hasn't run).
        addPaidOrder(
            subscription,
            'order_owed',
            new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        );
        await deliver(
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_owed',
                    subscription_id: subscription.id,
                    created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
                    currency: 'usd',
                    net_amount: 999,
                    customer: { external_id: `group:${groupId}` },
                },
            }),
        );
        expect((await billingRepository.getPlanRefund('order_owed'))?.status).toBe('requested');
        // The family is deleted, and Polar resumes the plan.
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
        subscription.status = 'active';
        subscription.ended_at = null;
        endingJobs.length = 0;
        await deliver(stateChanged(groupId));
        expect((await billingRepository.getPlanRefund('order_owed'))?.status).toBe('requested');
        await quietly(() => runQueued(0));
        expect(refundsMade().map(([order]) => order)).toContain('order_owed');
    });

    test('an owed order from before the cutoff, its order.paid delivered again after the deleted family’s plan is revoked, is the job’s: no commission', async () => {
        await creatorWithCode();
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        // Unpaid, then revoked by the job for the dissolved family (#188).
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await quietly(() => billing.cancelDissolvedPlan(groupId));
        expect(subscription.ended_at).toBeTruthy();
        // An invoice from the family's own time, with the creator's code, paid after the revoke:
        // owed back.
        const made = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        addPaidOrder(subscription, 'order_owed', made);
        polar.orders.at(-1)!.discount_id = 'disc_creator25';
        const paid = () =>
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_owed',
                    subscription_id: subscription.id,
                    created_at: made,
                    currency: 'usd',
                    net_amount: 999,
                    discount_id: 'disc_creator25',
                    customer: { external_id: `group:${groupId}` },
                },
            });
        await deliver(paid());
        expect((await billingRepository.getPlanRefund('order_owed'))?.status).toBe('requested');
        // The family is deleted, Polar resumes the plan, and HushOS revokes it again.
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
        subscription.status = 'active';
        subscription.ended_at = null;
        endingJobs.length = 0;
        await deliver(stateChanged(groupId));
        expect(
            (await billingRepository.getPlanEnding(subscription.id))?.paidAfter?.getTime(),
        ).toBeGreaterThan(Date.parse(made));
        // Polar delivers the order's order.paid again: still owed, and it earns nothing.
        await deliver(paid());
        expect((await billingRepository.getPlanRefund('order_owed'))?.status).toBe('requested');
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
        await quietly(() => runQueued(0));
        expect(refundsMade().map(([order]) => order)).toContain('order_owed');
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
    });

    test('an order from the family’s own time, its order.paid first delivered after the deleted family’s plan is revoked, is kept and earns its commission', async () => {
        await creatorWithCode();
        const { groupId, subscription } = await purgedFamily();
        // An invoice from before the plan ended, paid late, its delivery lost until after the revoke.
        const made = new Date(Date.now() - 3 * DAY).toISOString();
        addPaidOrder(subscription, 'order_used', made);
        polar.orders.at(-1)!.discount_id = 'disc_creator25';
        reinstate(subscription);
        await deliver(stateChanged(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        expect(
            (await billingRepository.getPlanEnding(subscription.id))?.paidAfter?.getTime(),
        ).toBeGreaterThan(Date.parse(made));
        await deliver(
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_used',
                    subscription_id: subscription.id,
                    created_at: made,
                    currency: 'usd',
                    net_amount: 999,
                    discount_id: 'disc_creator25',
                    customer: { external_id: `group:${groupId}` },
                },
            }),
        );
        expect((await billingRepository.getPlanRefund('order_used'))?.status).toBe('none');
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
        await quietly(() => runQueued(0));
        expect(refundsMade().map(([order]) => order)).toEqual(['order_reinstated']);
    });

    test('a deleted family’s ending written but its orders never noted, the plan then ended at Polar, is finished by the next reconcile', async () => {
        // Once `message` is logged at error level, the next orders read for `subscriptionId` fails:
        // after the ending is written, before its orders are noted.
        const failOrdersAfter = (message: string, subscriptionId: string) => {
            let armed = false;
            const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
                if ((entry as { message: string }).message === message) armed = true;
            });
            const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
            const original = fakeClient.orders.list.bind(fakeClient.orders);
            const orders = vi
                .spyOn(fakeClient.orders, 'list')
                .mockImplementation(async (query: Parameters<typeof original>[0]) => {
                    if (armed && query.subscription_id === subscriptionId) {
                        armed = false;
                        throw new PolarClientError(503, { error: 'ServiceUnavailable' });
                    }
                    return original(query);
                });
            return () => {
                error.mockRestore();
                warn.mockRestore();
                orders.mockRestore();
            };
        };
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        const restore = failOrdersAfter(
            'A deleted family’s plan is billing again: revoked, and what it took refunded',
            subscription.id,
        );
        try {
            await expect(
                billing.reconcileGroup(groupId, { fromDelivery: true }),
            ).rejects.toBeTruthy();
        } finally {
            restore();
        }
        expect((await billingRepository.getPlanEnding(subscription.id))?.paidAfter).toBeTruthy();
        expect(await billingRepository.getPlanRefund('order_reinstated')).toBeNull();
        // Polar ends it meanwhile; the daily reconcile reads the family.
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
    });

    test('an ending with no payment since its cutoff is read once, marked done, and never read again for it', async () => {
        const { groupId, subscription } = await purgedFamily();
        // Reinstated, nothing charged yet; the first run writes its ending, then can't read orders.
        subscription.status = 'active';
        subscription.ended_at = null;
        let armed = false;
        const reads: string[] = [];
        const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
            if (
                (entry as { message: string }).message ===
                'A deleted family’s plan is billing again: revoked, and what it took refunded'
            )
                armed = true;
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const orders = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementation(async (query: Parameters<typeof original>[0]) => {
                if (query.subscription_id === subscription.id) reads.push(subscription.id);
                if (armed && query.subscription_id === subscription.id) {
                    armed = false;
                    throw new PolarClientError(503, { error: 'ServiceUnavailable' });
                }
                return original(query);
            });
        try {
            await expect(
                billing.reconcileGroup(groupId, { fromDelivery: true }),
            ).rejects.toBeTruthy();
            expect(
                (await billingRepository.getPlanEnding(subscription.id))?.ordersNotedAt,
            ).toBeNull();
            // Polar ends it; the next reconcile reads its orders: none paid since the cutoff.
            subscription.status = 'canceled';
            subscription.ended_at = new Date().toISOString();
            await billing.reconcileGroup(groupId);
            expect(
                (await billingRepository.getPlanEnding(subscription.id))?.ordersNotedAt,
            ).toBeTruthy();
            reads.length = 0;
            await billing.reconcileGroup(groupId);
            await billing.reconcileGroup(groupId);
            expect(reads).toEqual([]);
        } finally {
            error.mockRestore();
            warn.mockRestore();
            orders.mockRestore();
        }
        expect(refundsMade()).toEqual([]);
    });

    test('an empty read of an ending, overtaken by a run that restarted it for a new charge, leaves that charge to be noted and refunded', async () => {
        const { groupId, subscription } = await purgedFamily();
        // Reinstated, nothing charged; the first run writes its ending, then can't read orders.
        subscription.status = 'active';
        subscription.ended_at = null;
        let calls = 0;
        let armedFail = false;
        let releaseA!: () => void;
        const aReleased = new Promise<void>((resolve) => (releaseA = resolve));
        let aHeld!: () => void;
        const aIsHeld = new Promise<void>((resolve) => (aHeld = resolve));
        let holdA = false;
        const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
            if (
                (entry as { message: string }).message ===
                'A deleted family’s plan is billing again: revoked, and what it took refunded'
            )
                armedFail = true;
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const orders = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementation(async (query: Parameters<typeof original>[0]) => {
                if (query.subscription_id === subscription.id) {
                    calls += 1;
                    if (armedFail) {
                        armedFail = false;
                        throw new PolarClientError(503, { error: 'ServiceUnavailable' });
                    }
                    if (holdA) {
                        // A's read: nothing paid since the cutoff, as Polar answers now; then held.
                        holdA = false;
                        const answer = structuredClone(await original(query));
                        aHeld();
                        await aReleased;
                        return answer;
                    }
                }
                return original(query);
            });
        try {
            await expect(
                billing.reconcileGroup(groupId, { fromDelivery: true }),
            ).rejects.toBeTruthy();
            // Polar ends it. Run A reads its orders (none paid since the cutoff) and is held.
            subscription.status = 'canceled';
            subscription.ended_at = new Date().toISOString();
            holdA = true;
            const runA = billing.reconcileGroup(groupId);
            await aIsHeld;
            // Meanwhile Polar reinstates it and charges it; run B restarts the ending, then its own
            // read of the orders fails.
            subscription.status = 'active';
            subscription.ended_at = null;
            addPaidOrder(subscription, 'order_new_charge');
            await expect(billing.reconcileGroup(groupId)).rejects.toBeTruthy();
            // Polar ends it again; A goes on and stamps its empty read.
            subscription.status = 'canceled';
            subscription.ended_at = new Date().toISOString();
            releaseA();
            await runA;
            // The next reconcile still reads and notes the new charge, and the job refunds it.
            endingJobs.length = 0;
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        } finally {
            error.mockRestore();
            warn.mockRestore();
            orders.mockRestore();
        }
        expect(calls).toBeGreaterThan(2);
        expect(refundsMade()).toEqual([['order_new_charge', 999]]);
    });

    test('a run that read the orders, then lost its lease to one that took the ending over for a new charge, notes nothing, and that charge is still noted and refunded', async () => {
        const { groupId, subscription } = await purgedFamily();
        reinstate(subscription);
        let failNext = false;
        let holdA = true;
        let releaseA!: () => void;
        const aReleased = new Promise<void>((resolve) => (releaseA = resolve));
        let aHeld!: () => void;
        const aIsHeld = new Promise<void>((resolve) => (aHeld = resolve));
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const orders = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementation(async (query: Parameters<typeof original>[0]) => {
                if (query.subscription_id === subscription.id) {
                    if (failNext) {
                        failNext = false;
                        throw new PolarClientError(503, { error: 'ServiceUnavailable' });
                    }
                    if (holdA) {
                        // A's read: the reinstated charge, as Polar answers now; then held.
                        holdA = false;
                        const answer = structuredClone(await original(query));
                        aHeld();
                        await aReleased;
                        return answer;
                    }
                }
                return original(query);
            });
        try {
            // Run A begins the ending, reads its orders and is held past its lease.
            const runA = billing.reconcileGroup(groupId, { fromDelivery: true });
            await aIsHeld;
            await rawSql(
                `update personal_plan_endings set lease_until = now() - interval '1 second' where subscription_id = '${subscription.id}'`,
            );
            // Polar charges it again; run B takes the ending over, then its own read fails.
            addPaidOrder(subscription, 'order_new_charge');
            failNext = true;
            await expect(billing.reconcileGroup(groupId)).rejects.toBeTruthy();
            // A goes on with its read, which never saw the new charge: refused, nothing noted.
            releaseA();
            await runA;
            expect(
                (await billingRepository.getPlanEnding(subscription.id))?.ordersNotedAt,
            ).toBeNull();
            expect(await billingRepository.getPlanRefund('order_reinstated')).toBeNull();
            expect(callsTo('subscriptions.revoke')).toEqual([]);
            // The next reconcile reads both charges, notes them and revokes; the job refunds both.
            endingJobs.length = 0;
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        } finally {
            error.mockRestore();
            warn.mockRestore();
            orders.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([
            `subscriptions.revoke:${subscription.id}`,
        ]);
        expect(refundsMade()).toEqual(
            expect.arrayContaining([
                ['order_new_charge', 999],
                ['order_reinstated', 999],
            ]),
        );
        expect(refundsMade()).toHaveLength(2);
    });

    test('an ending noted in an earlier round, restarted for a new charge whose read fails, has that charge noted and refunded once Polar ends the plan', async () => {
        const { groupId, subscription } = await purgedFamily();
        // A first round: reinstated and charged, revoked, its charge noted and refunded.
        reinstate(subscription);
        await quietly(async () => {
            await billing.reconcileGroup(groupId, { fromDelivery: true });
            await runQueued(0);
        });
        expect(refundsMade()).toEqual([['order_reinstated', 999]]);
        expect(
            (await billingRepository.getPlanEnding(subscription.id))?.ordersNotedAt,
        ).toBeTruthy();
        // Polar reinstates and charges it again; the run that restarts the ending can't read orders.
        reinstate(subscription, 'order_second_round');
        let armed = false;
        const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
            if (
                (entry as { message: string }).message ===
                'A deleted family’s plan is billing again: revoked, and what it took refunded'
            )
                armed = true;
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const orders = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementation(async (query: Parameters<typeof original>[0]) => {
                if (armed && query.subscription_id === subscription.id) {
                    armed = false;
                    throw new PolarClientError(503, { error: 'ServiceUnavailable' });
                }
                return original(query);
            });
        try {
            await expect(
                billing.reconcileGroup(groupId, { fromDelivery: true }),
            ).rejects.toBeTruthy();
        } finally {
            error.mockRestore();
            warn.mockRestore();
            orders.mockRestore();
        }
        // Polar ends it before anything else reads it; the daily reconcile reads the family.
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(refundsMade()).toEqual([
            ['order_reinstated', 999],
            ['order_second_round', 999],
        ]);
    });

    test('a plan HushOS revoked, reinstated, charged and ended again between reads: its own order.paid has the charge refunded', async () => {
        const { groupId, subscription } = await purgedFamily();
        subscription.status = 'active';
        subscription.ended_at = null;
        await deliver(stateChanged(groupId));
        await quietly(() => runQueued(0));
        expect((await billingRepository.getPlanEnding(subscription.id))?.revokedAt).toBeTruthy();
        // Reinstated, charged and ended again, with only the end seen by the next read.
        addPaidOrder(subscription, 'order_between');
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await deliver(stateChanged(groupId));
        endingJobs.length = 0;
        await deliver(
            signedWebhook({
                type: 'order.paid',
                data: {
                    id: 'order_between',
                    subscription_id: subscription.id,
                    created_at: new Date().toISOString(),
                    currency: 'usd',
                    net_amount: 999,
                    customer: { external_id: `group:${groupId}` },
                },
            }),
        );
        await quietly(() => runQueued(0));
        expect(refundsMade()).toEqual([['order_between', 999]]);
    });

    test('a deleted family’s plan past due beyond Polar’s first page of 100 is found by a delivery, and revoked', async () => {
        const { groupId } = await purgedFamily();
        for (let i = 0; i < 100; i++)
            familySubscription(groupId, {
                id: `sub_gone_${String(i).padStart(3, '0')}`,
                status: 'canceled',
                ended_at: new Date(Date.now() - 3 * DAY).toISOString(),
                product_id: PRO_FAMILY,
            });
        const hidden = familySubscription(groupId, {
            id: 'sub_zz_beyond',
            status: 'past_due',
            product_id: PRO_FAMILY,
        });
        await deliver(stateChanged(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_zz_beyond']);
        expect(hidden.ended_at).toBeTruthy();
    });

    test('a subscription another family’s row holds is never revoked for a deleted family', async () => {
        const { groupId } = await purgedFamily();
        const other = await familyOnPlan({ product: PRO_FAMILY });
        // Polar lists the other family's plan on the deleted family's customer (a hand edit).
        const theirs = polar.subscriptions.get(other.subscription.id)!;
        polar.customers.get(`group:${groupId}`)!.subscriptions.push(theirs);
        const errors = await deliver(stateChanged(groupId));
        expect(errors).toContain(
            'A deleted family’s plan is held by another family’s row; left alone',
        );
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect((await billingRepository.getGroupSubscription(other.subscription.id))?.groupId).toBe(
            other.groupId,
        );
    });
});

/*
 * One plan per family (H3): two billing holders, or two tabs, can't each open a checkout and
 * both pay; and when two plans run anyway (opened before this release, or made at Polar), the
 * newer is revoked and refunded whole.
 */
describe('one plan per family', () => {
    async function familyOfTwoHolders() {
        const organizer = await createTestAccount();
        const other = await createTestAccount();
        const { groupId } = await createTestFamily({
            organizerId: organizer.userId,
            members: [{ userId: other.userId, roles: ['billing'] }],
            pooled: true,
        });
        return { groupId, first: userOf(organizer), second: userOf(other) };
    }
    const expireClaim = (groupId: string) =>
        rawSql(
            `update group_checkouts set until = now() - interval '1 second' where group_id = '${groupId}'`,
        );

    test('a second billing holder can’t open a checkout while the first one’s is open; it changes nothing at Polar', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        polar.calls = [];
        await expect(
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            message:
                'Someone else in the family is at the checkout. You can choose a plan in about 24 hours.',
        });
        // Polar was asked whether that checkout is still open, and nothing changed there.
        expect(callsTo('checkouts.get')).toEqual(['checkouts.get:chk_1']);
        expect(callsTo('members.')).toEqual([]);
        expect(callsTo('checkouts.create')).toEqual([]);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(first.id);
        await expireClaim(groupId);
        await billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY });
        expect(callsTo('checkouts.create')).toHaveLength(1);
    });

    test('two holders at once on a family with a team customer: one checkout, the payer unchanged', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        // An earlier checkout made the team customer; it expired unpaid.
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        await expireClaim(groupId);
        polar.calls = [];
        const results = await Promise.allSettled([
            billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY }),
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ]);
        expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(callsTo('checkouts.create')).toHaveLength(1);
        const winner = results[0]!.status === 'fulfilled' ? first.id : second.id;
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(winner);
    });

    test('two at once on a family’s first checkout, and one person on two plans at once: one checkout each time', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        const both = await Promise.allSettled([
            billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY }),
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ]);
        expect(both.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
        expect(callsTo('checkouts.create')).toHaveLength(1);
        await expireClaim(groupId);
        polar.calls = [];
        // The two tabs overlap only while the first is still being opened: once its checkout is
        // made, a second choice is a later one and replaces it (the next test). So the first is
        // held at Polar until the second has its answer, however slowly the second arrives.
        const original = fakeClient.checkouts.create.bind(fakeClient.checkouts);
        let reached!: () => void;
        let release!: () => void;
        const held = new Promise<void>((resolve) => (reached = resolve));
        const released = new Promise<void>((resolve) => (release = resolve));
        const spy = vi
            .spyOn(fakeClient.checkouts, 'create')
            .mockImplementationOnce(async (body: Record<string, unknown>) => {
                reached();
                await released;
                return original(body);
            });
        try {
            const tab = billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
            await held;
            await expect(
                billing.startGroupCheckout(first, groupId, { productId: MAX_FAMILY }),
            ).rejects.toMatchObject({ status: 409 });
            release();
            await tab;
        } finally {
            spy.mockRestore();
        }
        expect(callsTo('checkouts.create')).toHaveLength(1);
    });

    test('a later choice replaces the person’s own checkout; one still being opened in another tab is never replaced', async () => {
        const { groupId, first } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        expect(callsTo('checkouts.create')).toHaveLength(1);
        // Later they choose again: that replaces their checkout. Polar is still making the new one
        // when they choose once more in another tab, which must wait for it.
        const original = fakeClient.checkouts.create.bind(fakeClient.checkouts);
        let reached!: () => void;
        let release!: () => void;
        const held = new Promise<void>((resolve) => (reached = resolve));
        const released = new Promise<void>((resolve) => (release = resolve));
        const spy = vi
            .spyOn(fakeClient.checkouts, 'create')
            .mockImplementationOnce(async (body: Record<string, unknown>) => {
                reached();
                await released;
                return original(body);
            });
        try {
            const later = billing.startGroupCheckout(first, groupId, { productId: MAX_FAMILY });
            await held;
            await expect(
                billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY, units: 5 }),
            ).rejects.toMatchObject({
                status: 409,
                message: 'A checkout is already opening. Try again in a moment.',
            });
            release();
            await later;
        } finally {
            spy.mockRestore();
        }
        expect(callsTo('checkouts.create')).toHaveLength(2);
        expect(polar.checkouts.at(-1)).toMatchObject({ products: [MAX_FAMILY] });
    });

    test('the same person choosing the same plan again gets the same checkout, from another network too; another plan opens a new one', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        const opened = await billing.startGroupCheckout(first, groupId, {
            productId: PRO_FAMILY,
            address: '203.0.113.7',
        });
        // Home, then the phone on mobile data: the same choice, the same link.
        expect(
            await billing.startGroupCheckout(first, groupId, {
                productId: PRO_FAMILY,
                address: '198.51.100.23',
            }),
        ).toEqual(opened);
        expect(callsTo('checkouts.create')).toHaveLength(1);
        // They change their mind: the earlier checkout no longer holds them back.
        await billing.startGroupCheckout(first, groupId, { productId: MAX_FAMILY });
        expect(callsTo('checkouts.create')).toHaveLength(2);
        expect(polar.checkouts.at(-1)).toMatchObject({ products: [MAX_FAMILY] });
        // Another holder still waits for it.
        await expect(
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
        expect(callsTo('checkouts.create')).toHaveLength(2);
    });

    test('a checkout Polar says expired frees the family at once; one paid sends the family to be read again', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        polar.checkoutStatus.set('chk_1', 'expired');
        await billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY });
        expect(callsTo('checkouts.create')).toHaveLength(2);
        // Paid at Polar just now, its plan made as the checkout is read; no delivery yet.
        const original = fakeClient.checkouts.get.bind(fakeClient.checkouts);
        const spy = vi
            .spyOn(fakeClient.checkouts, 'get')
            .mockImplementationOnce(async (id: string) => {
                familySubscription(groupId, { id: 'sub_paid', product_id: PRO_FAMILY });
                polar.checkoutStatus.set(id, 'succeeded');
                return original(id);
            });
        await expect(
            billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            message: 'This plan was just paid for. Refresh in a minute.',
        });
        spy.mockRestore();
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_paid');
        expect(callsTo('checkouts.create')).toHaveLength(2);
    });

    test('a claim lost while its checkout was being opened makes no checkout at Polar', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        const original = fakeClient.customers.getStateExternal.bind(fakeClient.customers);
        let stalled = false;
        const spy = vi
            .spyOn(fakeClient.customers, 'getStateExternal')
            .mockImplementation(async (externalId: string) => {
                // Once the first request holds the claim, it stalls past its hold, and the second
                // holder claims the family.
                const held = await rawSql(
                    `select 1 from group_checkouts where group_id = '${groupId}' and user_id = '${first.id}'`,
                );
                if (!stalled && held.rows.length) {
                    stalled = true;
                    await expireClaim(groupId);
                    expect(
                        (
                            await billingRepository.claimGroupCheckout(
                                groupId,
                                second.id,
                                PRO_FAMILY,
                                60_000,
                            )
                        ).status,
                    ).toBe('claimed');
                }
                return original(externalId);
            });
        try {
            await expect(
                billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY }),
            ).rejects.toMatchObject({ status: 409 });
        } finally {
            spy.mockRestore();
        }
        expect(stalled).toBe(true);
        expect(callsTo('checkouts.create')).toEqual([]);
    });

    test('a checkout Polar fails to make lets the family’s claim go', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        polar.checkoutFailures = 1;
        await expect(
            billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 503 });
        await billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY });
        expect(callsTo('checkouts.create')).toHaveLength(2);
    });

    test('claims are cleaned up: expired ones by the daily run, a deleted account’s at once', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        await expireClaim(groupId);
        expect(await billingRepository.deleteExpiredGroupCheckouts()).toBe(1);
        await billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY });
        await billing.revokeForDeletion(second.id);
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        expect(callsTo('checkouts.create')).toHaveLength(3);
    });

    /* A family on Family Pro whose second checkout was paid too: a newer live plan at Polar. */
    async function twoPlans(options: { periodEnd?: string } = {}) {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const newer = familySubscription(family.groupId, {
            id: 'sub_newer',
            product_id: PRO_FAMILY,
            created_at: new Date().toISOString(),
            ...(options.periodEnd ? { current_period_end: options.periodEnd } : {}),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_newer',
        );
        addPaidOrder(newer, 'order_newer');
        polar.calls = [];
        endingJobs.length = 0;
        return { ...family, newer };
    }
    const quietly = async <T>(run: () => Promise<T>) => {
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            return await run();
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
    };
    const stateChanged = (groupId: string) =>
        signedWebhook({
            type: 'customer.state_changed',
            data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
        });

    test('two tabs both paid: the newer is revoked at the next delivery and refunded whole; the family keeps its plan', async () => {
        const { groupId, subscription, newer } = await twoPlans();
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            expect((await billing.handleWebhook(await stateChanged(groupId))).status).toBe(200);
            expect(error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'A family had two live plans: one is revoked and its overlap refunded',
                }),
            );
        } finally {
            error.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_newer']);
        expect(subscription.ended_at).toBeNull();
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
        await quietly(() => runQueued(0));
        expect(refundsMade()).toEqual([['order_newer', 999]]);
        expect(await billingRepository.listOrphanedPlans()).toEqual([
            expect.objectContaining({ subscriptionId: 'sub_newer', secondPlan: true }),
        ]);
        expect(newer.ended_at).toBeTruthy();
        // Read again once revoked: the mirror shows it ended, so nothing else counts it as live.
        expect((await billingRepository.getGroupSubscription('sub_newer'))?.endedAt).toBeTruthy();
    });

    test('a plan HushOS never recorded, older than the family’s own: everything it took is refunded', async () => {
        const { groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        // Made in Polar's dashboard long ago, its deliveries lost: it never gave the family anything.
        const hidden = familySubscription(groupId, {
            id: 'sub_hidden',
            product_id: PRO_FAMILY,
            created_at: new Date(Date.now() - 90 * DAY).toISOString(),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_hidden',
        );
        addPaidOrder(hidden, 'order_hidden', new Date(Date.now() - 80 * DAY).toISOString());
        polar.calls = [];
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_hidden']);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
        expect(refundsMade()).toEqual([['order_hidden', 999]]);
    });

    test('a cancelled plan Polar reinstates beside the one the family bought since: the family keeps its plan, only the overlap is refunded', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription: older } = family;
        older.status = 'canceled';
        older.ended_at = new Date(Date.now() - 20 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        // The family bought another plan 19 days ago, and has been using it.
        const bought = familySubscription(groupId, {
            id: 'sub_bought',
            product_id: PRO_FAMILY,
            created_at: new Date(Date.now() - 19 * DAY).toISOString(),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_bought',
        );
        addPaidOrder(bought, 'order_bought', new Date(Date.now() - 19 * DAY).toISOString());
        await billing.reconcileGroup(groupId);
        // Polar reinstates the cancelled one, charging it before the family's purchase (a delivery
        // lost: HushOS still saw it ended) and again now.
        older.status = 'active';
        older.ended_at = null;
        addPaidOrder(older, 'order_unseen', new Date(Date.now() - 19.5 * DAY).toISOString());
        addPaidOrder(older, 'order_reinstated');
        polar.calls = [];
        endingJobs.length = 0;
        await quietly(async () => {
            expect((await billing.handleWebhook(await stateChanged(groupId))).status).toBe(200);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${older.id}`]);
        expect(bought.ended_at).toBeNull();
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_bought');
        // Only what the reinstated plan took since it ended: never the period it gave the family.
        expect(refundsMade().sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
            ['order_reinstated', 999],
            ['order_unseen', 999],
        ]);
    });

    test('a cure that stops after marking the plan is finished by the next reconcile, from the cutoff it was marked with', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription: older } = family;
        older.status = 'canceled';
        older.ended_at = new Date(Date.now() - 20 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        const bought = familySubscription(groupId, {
            id: 'sub_bought_interrupted',
            product_id: PRO_FAMILY,
            created_at: new Date(Date.now() - 19 * DAY).toISOString(),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== bought.id,
        );
        await billing.reconcileGroup(groupId);
        // Reinstated: charged once before the family's purchase was seen, and again now.
        older.status = 'active';
        older.ended_at = null;
        addPaidOrder(older, 'order_unseen', new Date(Date.now() - 19.5 * DAY).toISOString());
        addPaidOrder(older, 'order_reinstated');
        polar.calls = [];
        endingJobs.length = 0;
        // The cure marks it, then fails before its ending is written: Polar's orders can't be read.
        const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
            if (
                (entry as { message: string }).message ===
                'A family had two live plans: one is revoked and its overlap refunded'
            )
                polar.ordersFail = true;
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(billing.reconcileGroup(groupId)).rejects.toBeTruthy();
        } finally {
            error.mockRestore();
            warn.mockRestore();
            polar.ordersFail = false;
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(endingJobs).toEqual([]);
        // The next reconcile ends it, refunding only what it took since it ended.
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${older.id}`]);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(bought.id);
        expect(refundsMade().sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
            ['order_reinstated', 999],
            ['order_unseen', 999],
        ]);
    });

    test('a second plan Polar reinstates after its revoke is revoked again', async () => {
        const { groupId, subscription, newer } = await twoPlans();
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${newer.id}`]);
        // Polar's staff bring it back: it is still the second plan, and charging.
        newer.status = 'active';
        newer.ended_at = null;
        polar.calls = [];
        await quietly(() => billing.reconcileGroup(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${newer.id}`]);
        expect(newer.ended_at).toBeTruthy();
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
    });

    test('a cure that stops right after its mark, the plan then ended at Polar: the next reconcile notes and refunds its payment', async () => {
        const { groupId, newer } = await twoPlans();
        // The run stops as soon as the mark is written, before anything else is asked of Polar.
        const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
            if (
                (entry as { message: string }).message ===
                'A family had two live plans: one is revoked and its overlap refunded'
            )
                throw new Error('The run stopped.');
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(billing.reconcileGroup(groupId)).rejects.toThrow('The run stopped.');
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        // Its ending was written with the mark, its orders not yet noted.
        expect(await billingRepository.getPlanEnding(newer.id)).toMatchObject({
            outcome: 'settled',
            ordersNotedAt: null,
        });
        // Polar ends it meanwhile (the payer cancelled it).
        newer.status = 'canceled';
        newer.ended_at = new Date().toISOString();
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(refundsMade()).toEqual([['order_newer', 999]]);
    });

    test('a cure whose ending is written but its orders never noted, the plan then ended at Polar, is finished by the next reconcile', async () => {
        // Once `message` is logged at error level, the next orders read for `subscriptionId` fails:
        // after the ending is written, before its orders are noted.
        const failOrdersAfter = (message: string, subscriptionId: string) => {
            let armed = false;
            const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
                if ((entry as { message: string }).message === message) armed = true;
            });
            const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
            const original = fakeClient.orders.list.bind(fakeClient.orders);
            const orders = vi
                .spyOn(fakeClient.orders, 'list')
                .mockImplementation(async (query: Parameters<typeof original>[0]) => {
                    if (armed && query.subscription_id === subscriptionId) {
                        armed = false;
                        throw new PolarClientError(503, { error: 'ServiceUnavailable' });
                    }
                    return original(query);
                });
            return () => {
                error.mockRestore();
                warn.mockRestore();
                orders.mockRestore();
            };
        };
        const { groupId, newer } = await twoPlans();
        // Its order.paid came and went before any reconcile saw two plans: only the cure reads it.
        const restore = failOrdersAfter(
            'A family had two live plans: one is revoked and its overlap refunded',
            newer.id,
        );
        try {
            await expect(billing.reconcileGroup(groupId)).rejects.toBeTruthy();
        } finally {
            restore();
        }
        expect((await billingRepository.getPlanEnding(newer.id))?.paidAfter).toBeTruthy();
        expect(await billingRepository.getPlanRefund('order_newer')).toBeNull();
        expect(endingJobs).toEqual([]);
        // Polar ends it meanwhile (the payer cancelled it).
        newer.status = 'canceled';
        newer.ended_at = new Date().toISOString();
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect((await billingRepository.getPlanRefund('order_newer'))?.status).not.toBe('none');
        expect(refundsMade()).toEqual([['order_newer', 999]]);
        // Finished: the next reconcile asks Polar nothing more about it.
        polar.calls = [];
        await quietly(() => billing.reconcileGroup(groupId));
        expect(callsTo('subscriptions.revoke')).toEqual([]);
    });

    test('one second plan’s ending failing doesn’t stop the others; the run still fails, to be retried', async () => {
        const { groupId } = await twoPlans();
        const third = familySubscription(groupId, {
            id: 'sub_third',
            product_id: PRO_FAMILY,
            created_at: new Date().toISOString(),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== third.id,
        );
        // Whichever is ended first, sub_newer's ending can't read Polar's orders.
        let failNewer = false;
        const error = vi.spyOn(log, 'error').mockImplementation((entry) => {
            const { message, billing: fields } = entry as {
                message: string;
                billing?: { revoked?: string };
            };
            if (
                message ===
                    'A family had two live plans: one is revoked and its overlap refunded' &&
                fields?.revoked === 'sub_newer'
            )
                failNewer = true;
        });
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const orders = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementation(async (query: Parameters<typeof original>[0]) => {
                if (failNewer && query.subscription_id === 'sub_newer') {
                    failNewer = false;
                    throw new PolarClientError(503, { error: 'ServiceUnavailable' });
                }
                return original(query);
            });
        try {
            await expect(billing.reconcileGroup(groupId)).rejects.toBeTruthy();
        } finally {
            error.mockRestore();
            warn.mockRestore();
            orders.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${third.id}`]);
    });

    test('a plan Polar stopped listing, swept as ended, is no longer the family’s if it comes back beside the one bought since', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription: first } = family;
        // Polar answers 404 for it: swept as ended.
        polar.subscriptions.delete(first.id);
        const customer = polar.customers.get(`group:${groupId}`)!;
        customer.subscriptions = customer.subscriptions.filter((s) => s.id !== first.id);
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getGroupSubscription(first.id))?.endedAt).toBeTruthy();
        const bought = familySubscription(groupId, {
            id: 'sub_bought_swept',
            product_id: PRO_FAMILY,
        });
        await quietly(() => billing.reconcileGroup(groupId));
        // It comes back, and neither carries a creation time: no cure, so the family's plan is
        // the one it has used since.
        familySubscription(groupId, {
            ...first,
            status: 'active',
            ended_at: null,
            created_at: undefined,
        });
        bought.created_at = undefined;
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(bought.id);
    });

    test('while the second plan’s revoke waits on Polar, the family’s plan, pool and places stay the kept one', async () => {
        const { groupId, subscription, newer } = await twoPlans({
            periodEnd: new Date(Date.now() + 60 * DAY).toISOString(),
        });
        polar.revokeRefusals.set(newer.id, { status: 409, error: 'SubscriptionLocked' });
        await quietly(() => billing.reconcileGroup(groupId));
        expect(newer.ended_at).toBeNull();
        // The newer one ends later, but it is never the family's plan.
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
        // Never given back: the job revokes it before refunding.
        await quietly(async () => {
            await expect(billing.endPersonalPlans(endingJobs[0]!)).rejects.toBeTruthy();
        });
        expect(refundsMade()).toEqual([]);
        polar.revokeRefusals.delete(newer.id);
        await quietly(() => billing.endPersonalPlans(endingJobs[0]!));
        expect(newer.ended_at).toBeTruthy();
        expect(refundsMade()).toEqual([['order_newer', 999]]);
    });

    test('found by the second plan’s own order.paid (even past due), the daily run, or two at once: revoked once, refunded once, no commission', async () => {
        await growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
        const { groupId, newer } = await twoPlans();
        // Past due: Polar's state doesn't list it; only the delivery names it.
        newer.status = 'past_due';
        await quietly(async () => {
            expect(
                (
                    await billing.handleWebhook(
                        await signedWebhook({
                            type: 'order.paid',
                            data: {
                                id: 'order_newer',
                                subscription_id: newer.id,
                                created_at: new Date().toISOString(),
                                currency: 'usd',
                                net_amount: 999,
                                discount_id: 'disc_creator25',
                                customer: { external_id: `group:${groupId}` },
                            },
                        }),
                    )
                ).status,
            ).toBe(200);
            await Promise.all([billing.reconcileGroup(groupId), billing.reconcileGroup(groupId)]);
            await runQueued(0);
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_newer']);
        expect(refundsMade()).toEqual([['order_newer', 999]]);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
    });

    test('a commission recorded before the cure is taken back', async () => {
        await growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
        const { groupId, newer } = await twoPlans();
        // Its order.paid came before any reconcile saw two plans (a delivery that named only the
        // customer, say): the commission was recorded.
        await growthRepository.recordEarning({
            affiliateId: (await affiliatesNow())[0]!.id,
            orderId: 'order_newer',
            userId: null,
            currency: 'usd',
            netAmount: 999,
        });
        expect((await affiliatesNow())[0]!.stats.orders).toBe(1);
        await quietly(() => billing.reconcileGroup(groupId));
        expect(newer.ended_at).toBeTruthy();
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
    });

    test('two cures at once, each reading a different plan as the family’s, end only one plan', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription: older } = family;
        // Its payment failed: no plan is live in the mirror.
        older.status = 'unpaid';
        await quietly(() => billing.reconcileGroup(groupId));
        // A plan bought meanwhile, recorded as the family's.
        const newer = familySubscription(groupId, {
            id: 'sub_bought_meanwhile',
            product_id: PRO_FAMILY,
            created_at: new Date().toISOString(),
        });
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(newer.id);
        // The old plan's failed payment goes through after all: two live plans at Polar.
        older.status = 'active';
        polar.calls = [];
        endingJobs.length = 0;
        const waiting = async (count: number) => {
            for (let tries = 0; tries < 500; tries++) {
                const { rows } = await rawSql(
                    "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
                );
                if ((rows[0] as { n: number }).n >= count) return;
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error('The reconcile never waited on the family’s row');
        };
        // Another write of the family's state holds its row; the first cure reads and waits.
        const holder = await db.$client.connect();
        let first: Promise<unknown> | undefined;
        let second: Promise<unknown> | undefined;
        try {
            await holder.query('begin');
            await holder.query('select id from groups where id = $1 for update', [groupId]);
            first = quietly(() => billing.reconcileGroup(groupId));
            await waiting(1);
            // That write records the old plan's payment: the mirror now reads it as the family's.
            await rawSql(
                `update group_billing_subscriptions set status = 'active' where id = '${older.id}'`,
            );
            second = quietly(() => billing.reconcileGroup(groupId));
            await waiting(2);
        } finally {
            await holder.query('commit');
            holder.release();
        }
        await Promise.all([first, second]);
        await quietly(() => runQueued(0));
        // One plan revoked, one kept: the family is never left without its plan. (The second cure,
        // whose reading predates the first one's revoke, may ask Polar to revoke that same plan
        // again; Polar answers that it is already cancelled.)
        expect(new Set(callsTo('subscriptions.revoke')).size).toBe(1);
        const refunded = refundsMade().map(([order]) => order);
        expect(new Set(refunded).size).toBe(refunded.length);
        expect(Boolean(older.ended_at) !== Boolean(newer.ended_at)).toBe(true);
        expect(await billingRepository.getLiveGroupSubscription(groupId)).not.toBeNull();
    });

    test('a plan whose product couldn’t be read when it ended is no longer the family’s if it comes back beside the one bought since', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription: first } = family;
        // Moved to a product the catalogue can't read, then ended at Polar.
        first.product_id = 'prod_archived';
        await quietly(() => billing.reconcileGroup(groupId));
        first.status = 'canceled';
        first.ended_at = new Date(Date.now() - DAY).toISOString();
        await quietly(() => billing.reconcileGroup(groupId));
        const bought = familySubscription(groupId, { id: 'sub_bought3', product_id: PRO_FAMILY });
        await quietly(() => billing.reconcileGroup(groupId));
        // It comes back on its family product, and neither carries a creation time: no cure, so
        // the family's plan is the one it has used since.
        first.product_id = PRO_FAMILY;
        first.status = 'active';
        first.ended_at = null;
        first.created_at = undefined;
        bought.created_at = undefined;
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(bought.id);
    });

    test('a commission delivered after the cure noted the order is never recorded, and the job refunds the order', async () => {
        await growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
        const { groupId, newer } = await twoPlans();
        await quietly(() => billing.reconcileGroup(groupId));
        expect(newer.ended_at).toBeTruthy();
        // Its order.paid, racing the cure, records the commission after the ending withdrew it.
        expect(
            await growthRepository.recordEarning({
                affiliateId: (await affiliatesNow())[0]!.id,
                orderId: 'order_newer',
                userId: null,
                currency: 'usd',
                netAmount: 999,
            }),
        ).toEqual([]);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
        await quietly(() => runQueued(0));
        expect(refundsMade()).toEqual([['order_newer', 999]]);
        expect((await affiliatesNow())[0]!.stats.orders).toBe(0);
    });

    test('two live plans without Polar’s creation times: none revoked, on that reconcile or the next, and it is said each time', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        familySubscription(groupId, { id: 'sub_x', product_id: PRO_FAMILY, created_at: undefined });
        familySubscription(groupId, {
            id: 'sub_y',
            product_id: PRO_FAMILY,
            created_at: undefined,
            current_period_end: new Date(Date.now() + 300 * DAY).toISOString(),
        });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await billing.reconcileGroup(groupId);
            // The first read took one for the family's; the next must still not cure from that.
            await billing.reconcileGroup(groupId);
            const said = error.mock.calls.filter(
                ([entry]) =>
                    (entry as { message?: string }).message ===
                    'A family has two live plans and Polar gives no creation time; none revoked',
            );
            expect(said).toHaveLength(2);
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(endingJobs).toEqual([]);
    });

    test('two plans a first reconcile sees at once: the older is the family’s from the first write, though the newer runs longer', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const older = familySubscription(groupId, {
            id: 'sub_older',
            product_id: PRO_FAMILY,
            created_at: new Date(Date.now() - 60_000).toISOString(),
        });
        const newer = familySubscription(groupId, {
            id: 'sub_newer2',
            product_id: PRO_FAMILY,
            created_at: new Date(Date.now() - 30_000).toISOString(),
            current_period_end: new Date(Date.now() + 300 * DAY).toISOString(),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== older.id && order.subscription_id !== newer.id,
        );
        addPaidOrder(newer, 'order_newer2');
        polar.calls = [];
        endingJobs.length = 0;
        // Its revoke waits on Polar: the newer is never the family's plan meanwhile.
        polar.revokeRefusals.set(newer.id, { status: 409, error: 'SubscriptionLocked' });
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(older.id);
        expect((await billingRepository.getGroupSubscription(newer.id))?.servedUntil).toBeNull();
        polar.revokeRefusals.delete(newer.id);
        await quietly(() => runQueued(0));
        expect(refundsMade()).toEqual([['order_newer2', 999]]);
    });

    test('a plan that ended is no longer the family’s if it comes back beside the one bought since', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription: first } = family;
        first.status = 'canceled';
        first.ended_at = new Date(Date.now() - DAY).toISOString();
        await billing.reconcileGroup(groupId);
        const bought = familySubscription(groupId, { id: 'sub_bought2', product_id: PRO_FAMILY });
        await billing.reconcileGroup(groupId);
        // The first comes back, and neither carries a creation time: no cure, so the family's
        // plan must be the one it has used since, not the one that served it first long ago.
        first.status = 'active';
        first.ended_at = null;
        first.created_at = undefined;
        bought.created_at = undefined;
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(bought.id);
    });

    test('a plan recorded while incomplete, paid after the family bought another, never served it: refunded whole', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const started = new Date(Date.now() - 60_000).toISOString();
        // X's checkout waits on the bank: recorded incomplete.
        const x = familySubscription(groupId, {
            id: 'sub_x',
            product_id: PRO_FAMILY,
            status: 'incomplete',
            created_at: started,
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_x',
        );
        await quietly(() => billing.reconcileGroup(groupId));
        // Y, ten seconds later, is paid and becomes the family's plan.
        familySubscription(groupId, {
            id: 'sub_y',
            product_id: PRO_FAMILY,
            created_at: new Date(Date.parse(started) + 10_000).toISOString(),
        });
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_y');
        // X's payment lands.
        x.status = 'active';
        addPaidOrder(x, 'order_x', started);
        polar.calls = [];
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_x']);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_y');
        expect(refundsMade()).toEqual([['order_x', 999]]);
    });

    test('a plan whose lapsed revoke noted its charge as paid before, then bought beside the family’s, never served it: refunded whole', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const started = new Date(Date.now() - 2 * DAY).toISOString();
        // X's checkout waited on the bank two days ago, and its invoice was paid since.
        const x = familySubscription(groupId, {
            id: 'sub_x',
            product_id: PRO_FAMILY,
            status: 'incomplete',
            created_at: started,
            current_period_start: started,
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_x',
        );
        addPaidOrder(x, 'order_x', started);
        // A lapsed revoke of it (revokeLapsed, as a checkout's) found that payment and gave up:
        // the charge noted as paid before, the ending dropped.
        const owner = randomUUID();
        await billingRepository.beginLapsedRevoke({
            subscriptionId: 'sub_x',
            userId: groupId,
            at: new Date(),
            owner,
            leaseMs: 60_000,
        });
        await billingRepository.notePaidBeforeRevoke([
            {
                orderId: 'order_x',
                subscriptionId: 'sub_x',
                refundKey: `lapsed:${randomUUID()}`,
                currency: 'usd',
            },
        ]);
        await billingRepository.dropPlanEnding('sub_x');
        await billingRepository.releasePlanEndingLease('sub_x', owner);
        expect((await billingRepository.getPlanRefund('order_x'))?.status).toBe('none');
        // Y is paid and becomes the family's plan; then Polar shows X active.
        familySubscription(groupId, {
            id: 'sub_y',
            product_id: PRO_FAMILY,
            created_at: new Date().toISOString(),
        });
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_y');
        x.status = 'active';
        polar.calls = [];
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_x']);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_y');
        expect(refundsMade()).toEqual([['order_x', 999]]);
    });

    test('a plan that lapsed, then resumed after the family bought a replacement: the replacement is kept, and the resumed plan revoked and its new charge refunded', async () => {
        const { groupId, subscription: a } = await familyOnPlan({ product: PRO_FAMILY });
        // A's payment fails: unpaid, nothing supplies the family.
        a.status = 'unpaid';
        await quietly(() => billing.reconcileGroup(groupId));
        expect(await billingRepository.getLiveGroupSubscription(groupId)).toBeNull();
        // The family buys B, which supplies it from now on.
        familySubscription(groupId, {
            id: 'sub_b',
            product_id: PRO_FAMILY,
            created_at: new Date().toISOString(),
        });
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_b');
        // A's card is updated: Polar resumes it and charges it again.
        a.status = 'active';
        addPaidOrder(a, 'order_a_resumed');
        polar.calls = [];
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${a.id}`]);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_b');
        expect(refundsMade()).toEqual([['order_a_resumed', 999]]);
    });

    test('a plan that lapsed, replaced by one that lapsed too, then resumed: the resumed plan is the family’s, nothing revoked', async () => {
        const { groupId, subscription: a } = await familyOnPlan({ product: PRO_FAMILY });
        a.status = 'unpaid';
        await quietly(() => billing.reconcileGroup(groupId));
        const b = familySubscription(groupId, {
            id: 'sub_b',
            product_id: PRO_FAMILY,
            created_at: new Date().toISOString(),
        });
        await quietly(() => billing.reconcileGroup(groupId));
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_b');
        // B's payment fails too; then Polar resumes A.
        b.status = 'unpaid';
        await quietly(() => billing.reconcileGroup(groupId));
        expect(await billingRepository.getLiveGroupSubscription(groupId)).toBeNull();
        a.status = 'active';
        addPaidOrder(a, 'order_a_resumed');
        polar.calls = [];
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(a.id);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(refundsMade()).toEqual([]);
    });

    test('a delivery that names a plan, its reading older than one written meanwhile, reads Polar again: the plan is recorded and the one bought second refunded', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const t0 = Date.now() - 60_000;
        const a = familySubscription(groupId, {
            id: 'sub_a',
            product_id: PRO_FAMILY,
            created_at: new Date(t0).toISOString(),
        });
        const b = familySubscription(groupId, {
            id: 'sub_b',
            product_id: PRO_FAMILY,
            created_at: new Date(t0 + 10_000).toISOString(),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_a' && order.subscription_id !== 'sub_b',
        );
        addPaidOrder(a, 'order_a', new Date(t0).toISOString());
        addPaidOrder(b, 'order_b', new Date(t0 + 10_000).toISOString());
        // Polar's state lags: it lists neither yet.
        polar.customers.get(`group:${groupId}`)!.subscriptions = [];
        // B's delivery begins reading first and is held reading its plan; A's begins after, reads
        // and writes; then B's goes on, its reading the older of the two.
        const original = fakeClient.subscriptions.get.bind(fakeClient.subscriptions);
        let bHeld!: () => void;
        const bIsHeld = new Promise<void>((resolve) => (bHeld = resolve));
        let aWritten!: () => void;
        const aHasWritten = new Promise<void>((resolve) => (aWritten = resolve));
        let gated = false;
        const spy = vi
            .spyOn(fakeClient.subscriptions, 'get')
            .mockImplementation(async (id: string) => {
                if (id === 'sub_b' && !gated) {
                    gated = true;
                    bHeld();
                    await aHasWritten;
                }
                return original(id);
            });
        endingJobs.length = 0;
        try {
            await quietly(async () => {
                const second = billing.reconcileGroup(groupId, {
                    subscriptionId: 'sub_b',
                    fromDelivery: true,
                });
                await bIsHeld;
                await billing
                    .reconcileGroup(groupId, { subscriptionId: 'sub_a', fromDelivery: true })
                    .finally(aWritten);
                await second;
                await runQueued(0);
            });
        } finally {
            spy.mockRestore();
        }
        // B's plan was recorded after all, and cured: A stays the family's, B is refunded whole.
        expect(await billingRepository.getGroupSubscription('sub_b')).not.toBeNull();
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_a');
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_b']);
        expect(refundsMade()).toEqual([['order_b', 999]]);
    });

    test('two deliveries at once, for two plans Polar’s state doesn’t list yet: neither sweeps the other, and the one bought second is refunded whole', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        const t0 = Date.now() - 60_000;
        const a = familySubscription(groupId, {
            id: 'sub_a',
            product_id: PRO_FAMILY,
            created_at: new Date(t0).toISOString(),
        });
        const b = familySubscription(groupId, {
            id: 'sub_b',
            product_id: PRO_FAMILY,
            created_at: new Date(t0 + 10_000).toISOString(),
            // Yearly: it runs longer, which mustn't make it the family's plan.
            current_period_end: new Date(Date.now() + 300 * DAY).toISOString(),
        });
        polar.checkoutOrders = polar.checkoutOrders.filter(
            (order) => order.subscription_id !== 'sub_a' && order.subscription_id !== 'sub_b',
        );
        addPaidOrder(a, 'order_a', new Date(t0).toISOString());
        addPaidOrder(b, 'order_b', new Date(t0 + 10_000).toISOString());
        // Polar's state lags: it lists neither yet.
        const customer = polar.customers.get(`group:${groupId}`)!;
        customer.subscriptions = [];
        // Each delivery reads the mirror before the other writes it: A's waits until B's has
        // read it, and B's then waits until A's has written.
        const original = fakeClient.subscriptions.get.bind(fakeClient.subscriptions);
        let bRead!: () => void;
        const bHasRead = new Promise<void>((resolve) => (bRead = resolve));
        let aWritten!: () => void;
        const aHasWritten = new Promise<void>((resolve) => (aWritten = resolve));
        const gated = { a: false, b: false };
        const spy = vi
            .spyOn(fakeClient.subscriptions, 'get')
            .mockImplementation(async (id: string) => {
                if (id === 'sub_a' && !gated.a) {
                    gated.a = true;
                    await bHasRead;
                }
                if (id === 'sub_b' && !gated.b) {
                    gated.b = true;
                    bRead();
                    await aHasWritten;
                }
                return original(id);
            });
        // A begins reading first (its reading is drawn before it asks Polar for the state), then B.
        const stateOriginal = fakeClient.customers.getStateExternal.bind(fakeClient.customers);
        let aBegan!: () => void;
        const aHasBegun = new Promise<void>((resolve) => (aBegan = resolve));
        const state = vi
            .spyOn(fakeClient.customers, 'getStateExternal')
            .mockImplementationOnce(async (externalId: string) => {
                aBegan();
                return stateOriginal(externalId);
            });
        try {
            await quietly(async () => {
                const first = billing
                    .reconcileGroup(groupId, { subscriptionId: 'sub_a', fromDelivery: true })
                    .finally(aWritten);
                await aHasBegun;
                await Promise.all([
                    first,
                    billing.reconcileGroup(groupId, {
                        subscriptionId: 'sub_b',
                        fromDelivery: true,
                    }),
                ]);
            });
        } finally {
            spy.mockRestore();
            state.mockRestore();
        }
        // B's write didn't sweep A; and A, written first, is the family's plan though B runs longer.
        expect((await billingRepository.getGroupSubscription('sub_a'))?.endedAt).toBeNull();
        expect((await billingRepository.getGroupSubscription('sub_b'))?.endedAt).toBeNull();
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe('sub_a');
        const kept = 'sub_a';
        const other = 'sub_b';
        // Once Polar's state lists both, the daily run cures it: the family's plan stays, the
        // other never served the family and is refunded whole.
        customer.subscriptions = [a, b];
        polar.calls = [];
        endingJobs.length = 0;
        await quietly(async () => {
            await billing.reconcileGroup(groupId);
            await runQueued(0);
        });
        expect(callsTo('subscriptions.revoke')).toEqual([`subscriptions.revoke:${other}`]);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(kept);
        expect(refundsMade()).toEqual([['order_b', 999]]);
    });

    test('the same plan with other places or another currency opens a new checkout for the same holder', async () => {
        const { groupId, first } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY, units: 4 });
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY, units: 5 });
        expect(callsTo('checkouts.create')).toHaveLength(2);
        expect(polar.checkouts.at(-1)).toMatchObject({ units: 5 });
        await billing.startGroupCheckout(first, groupId, {
            productId: PRO_FAMILY,
            units: 5,
            currency: 'eur',
        });
        expect(callsTo('checkouts.create')).toHaveLength(3);
        expect(polar.checkouts.at(-1)).toMatchObject({ units: 5, currency: 'eur' });
    });

    test('a checkout Polar answers without an expiry holds the family for Polar’s 24 hours', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        const original = fakeClient.checkouts.create.bind(fakeClient.checkouts);
        const spy = vi
            .spyOn(fakeClient.checkouts, 'create')
            .mockImplementationOnce(async (body: Record<string, unknown>) => {
                const { expires_at: _expires, ...made } = await original(body);
                return made as Awaited<ReturnType<typeof original>>;
            });
        try {
            await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        } finally {
            spy.mockRestore();
        }
        await expect(
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            message:
                'Someone else in the family is at the checkout. You can choose a plan in about 24 hours.',
        });
    });

    test('another holder’s checkout opened hours ago is told in hours', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        await rawSql(
            `update group_checkouts set created_at = now() - interval '3 hours', until = now() + interval '21 hours' where group_id = '${groupId}'`,
        );
        await expect(
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            message:
                'Someone else in the family is at the checkout. You can choose a plan in about 21 hours.',
        });
    });

    test('the same plan again asks Polar first: a checkout that failed there is replaced by a new one', async () => {
        const { groupId, first } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        polar.checkoutStatus.set('chk_1', 'failed');
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        expect(callsTo('checkouts.get')).toEqual(['checkouts.get:chk_1']);
        expect(callsTo('checkouts.create')).toHaveLength(2);
    });

    test('a request that stalled past its hold goes on if nobody took the family meanwhile', async () => {
        const { groupId, first } = await familyOfTwoHolders();
        const original = fakeClient.customers.getStateExternal.bind(fakeClient.customers);
        let stalled = false;
        const spy = vi
            .spyOn(fakeClient.customers, 'getStateExternal')
            .mockImplementation(async (externalId: string) => {
                const held = await rawSql(
                    `select 1 from group_checkouts where group_id = '${groupId}' and user_id = '${first.id}'`,
                );
                if (!stalled && held.rows.length) {
                    stalled = true;
                    await expireClaim(groupId);
                }
                return original(externalId);
            });
        try {
            await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        } finally {
            spy.mockRestore();
        }
        expect(stalled).toBe(true);
        expect(callsTo('checkouts.create')).toHaveLength(1);
    });

    test('a request whose claim another took while it ended the family’s lapsed plan stops before the payer takeover', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        // The first holder pays for a plan that lapsed.
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        const lapsed = familySubscription(groupId, {
            id: 'sub_lapsed',
            product_id: PRO_FAMILY,
            status: 'unpaid',
        });
        await quietly(() => billing.reconcileGroup(groupId));
        await expireClaim(groupId);
        polar.calls = [];
        const original = fakeClient.subscriptions.revoke.bind(fakeClient.subscriptions);
        const spy = vi
            .spyOn(fakeClient.subscriptions, 'revoke')
            .mockImplementationOnce(async (id: string) => {
                // The revoke is slow: the second holder's hold lapses, and the first claims the family.
                await expireClaim(groupId);
                await billingRepository.claimGroupCheckout(groupId, first.id, MAX_FAMILY, 60_000);
                return original(id);
            });
        try {
            await expect(
                billing.startGroupCheckout(second, groupId, {
                    productId: PRO_FAMILY,
                    endLapsed: ['sub_lapsed'],
                }),
            ).rejects.toMatchObject({
                status: 409,
                message:
                    'Someone else in the family is at the checkout. Try again in a few minutes.',
            });
        } finally {
            spy.mockRestore();
        }
        expect(lapsed.ended_at).toBeTruthy();
        // Nobody was made the payer, and no checkout was opened.
        expect(callsTo('members.')).toEqual([]);
        expect((await billingRepository.getGroupCustomer(groupId))?.payerUserId).toBe(first.id);
        expect(callsTo('checkouts.create')).toEqual([]);
    });

    test('a holder who no longer holds billing still holds the family while their checkout can be paid', async () => {
        const { groupId, first, second } = await familyOfTwoHolders();
        await billing.startGroupCheckout(first, groupId, { productId: PRO_FAMILY });
        await setTestMember({ groupId, userId: first.id, state: 'active', roles: [] });
        // Still open at Polar: they could still pay it.
        await expect(
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({ status: 409 });
        expect(callsTo('checkouts.create')).toHaveLength(1);
        // Paid: the family has its plan.
        polar.checkoutStatus.set('chk_1', 'succeeded');
        await expect(
            billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            message: 'This plan was just paid for. Refresh in a minute.',
        });
        // Expired instead: the next holder may choose.
        polar.checkoutStatus.set('chk_1', 'expired');
        await billing.startGroupCheckout(second, groupId, { productId: PRO_FAMILY });
        expect(callsTo('checkouts.create')).toHaveLength(2);
    });

    test('a commission already paid out on an order refunded whole comes off the next payout once, however often the cure runs', async () => {
        await growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
        const { groupId, newer } = await twoPlans();
        await growthRepository.recordEarning({
            affiliateId: (await affiliatesNow())[0]!.id,
            orderId: 'order_newer',
            userId: null,
            currency: 'usd',
            netAmount: 999,
        });
        await rawSql(
            `update affiliate_earnings set paid_at = now() where order_id = 'order_newer'`,
        );
        // Polar refuses the revoke at first: the cure runs again at the next reconcile.
        polar.revokeRefusals.set(newer.id, { status: 409, error: 'SubscriptionLocked' });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await billing.reconcileGroup(groupId);
            await billing.reconcileGroup(groupId);
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
        expect((await affiliatesNow())[0]!.stats).toMatchObject({
            orders: 0,
            earnings: { usd: { waiting: 0, ready: -199, paid: 199 } },
        });
    });

    test('a refund refused for a dispute holds the commission until that is decided, also when the plan is revoked again', async () => {
        await growth.createAffiliate({
            name: 'Creator',
            slug: 'creator',
            code: 'creator25',
            percentOff: 25,
            duration: 'forever',
            commissionBps: 2000,
        });
        const { groupId, newer } = await twoPlans();
        await growthRepository.recordEarning({
            affiliateId: (await affiliatesNow())[0]!.id,
            orderId: 'order_newer',
            userId: null,
            currency: 'usd',
            netAmount: 999,
        });
        // Long past its 30 days: nothing else holds it.
        await rawSql(`update affiliate_earnings set order_paid_at = now() - interval '40 days'`);
        polar.refusedOrders.set('order_newer', 'RefundDisputedPayment');
        const usd = async () => (await affiliatesNow())[0]!.stats.earnings.usd;
        const revokedAndRefused = () =>
            quietly(async () => {
                await billing.reconcileGroup(groupId);
                await runQueued(endingJobs.length - 1);
            });
        await revokedAndRefused();
        expect(callsTo('refunds.create:order_newer')).toHaveLength(1);
        expect(await usd()).toEqual({ waiting: 199, nextReadyAt: null, ready: 0, paid: 0 });
        // Polar lets the plan run again, and HushOS revokes it a second time.
        newer.ended_at = null;
        newer.status = 'active';
        await revokedAndRefused();
        expect(callsTo('subscriptions.revoke')).toHaveLength(2);
        await orderRefundsRepository.noteDisputes(
            new Map([['order_newer', null]]),
            await billingRepository.readingStamp(),
        );
        expect(await usd()).toMatchObject({ waiting: 0, ready: 199 });
    });
});

describe('cancelling and payers', () => {
    test('a cancelled plan frees its payer; the family keeps its places and pool until it ends', async () => {
        const { payer, groupId, areaIds, subscription } = await familyOnPlan({ units: 7 });
        expect(await billingRepository.listGroupsPaidBy(payer.id)).toEqual([groupId]);
        subscription.cancel_at_period_end = true;
        await billing.reconcileGroup(groupId);
        expect(await billingRepository.listGroupsPaidBy(payer.id)).toEqual([]);
        await expect(billing.revokeForDeletion(payer.id)).resolves.toBe(false);
        expect(await seatLimit(groupId)).toBe(7);
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(FAMILY_POOL);
    });

    test('a live plan whose payer’s account is gone is revoked at once; one set to end runs out', async () => {
        const { payer, groupId, areaIds, subscription } = await familyOnPlan({ units: 7 });
        await deleteTestAccount(payer.id);
        const delivery = await signedWebhook({
            type: 'customer.state_changed',
            data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
        });
        expect((await billing.handleWebhook(delivery)).status).toBe(200);
        expect(polar.calls).toContain(`subscriptions.revoke:${subscription.id}`);
        expect(await billingRepository.getLiveGroupSubscription(groupId)).toBeNull();
        expect(await seatLimit(groupId)).toBeNull();
        expect((await driveRepository.getStorage(areaIds[0]!))?.allowance).toBe(0n);

        const ending = await familyOnPlan({ units: 7 });
        ending.subscription.cancel_at_period_end = true;
        await billing.reconcileGroup(ending.groupId);
        await deleteTestAccount(ending.payer.id);
        polar.calls = [];
        await billing.reconcileGroup(ending.groupId);
        expect(polar.calls.filter((call) => call.startsWith('subscriptions.revoke'))).toEqual([]);
        expect(await seatLimit(ending.groupId)).toBe(7);
    });

    test('a former payer sees the plan only while it is live', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 7 });
        await setTestMember({ groupId, userId: payer.id, state: 'left' });
        await expect(billing.getGroupBilling(payer, groupId)).resolves.toMatchObject({
            enabled: true,
        });
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        await expect(billing.getGroupBilling(payer, groupId)).rejects.toMatchObject({
            status: 404,
        });
    });
});

describe('cancelling and resuming a family plan in HushOS', () => {
    const endings = () => polar.calls.filter((call) => call.includes('"cancel_at_period_end"'));
    const ending = async (groupId: string) =>
        (await billingRepository.getLiveGroupSubscription(groupId))?.cancelAtPeriodEnd;

    test('the payer sets the plan to end with their reason, then takes it back; each is read back from Polar', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 7 });
        const cancelled = await billing.cancelGroupPlan(payer, groupId, {
            reason: 'too_expensive',
            comment: '  We share one account now.  ',
        });
        expect(endings()).toEqual([
            `subscriptions.update:${subscription.id}:${JSON.stringify({
                cancel_at_period_end: true,
                customer_cancellation_reason: 'too_expensive',
                customer_cancellation_comment: 'We share one account now.',
            })}`,
        ]);
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(await ending(groupId)).toBe(true);
        expect(cancelled.billing).toMatchObject({ subscription: { cancelAtPeriodEnd: true } });
        // The family keeps what it paid for until the period ends.
        expect(await seatLimit(groupId)).toBe(7);

        polar.calls = [];
        const resumed = await billing.resumeGroupPlan(payer, groupId);
        expect(endings()).toEqual([
            `subscriptions.update:${subscription.id}:${JSON.stringify({ cancel_at_period_end: false })}`,
        ]);
        expect(await ending(groupId)).toBe(false);
        expect(resumed.billing).toMatchObject({ subscription: { cancelAtPeriodEnd: false } });
    });

    test('nobody but the payer can cancel or resume, a second billing holder included', async () => {
        const { groupId, others } = await familyOnPlan({ members: 1 });
        const member = others[0]!;
        await expect(billing.cancelGroupPlan(userOf(member), groupId)).rejects.toMatchObject({
            status: 403,
        });
        await setTestMember({
            groupId,
            userId: member.userId,
            state: 'active',
            roles: ['billing', 'members'],
        });
        await expect(billing.cancelGroupPlan(userOf(member), groupId)).rejects.toMatchObject({
            status: 403,
        });
        await expect(billing.resumeGroupPlan(userOf(member), groupId)).rejects.toMatchObject({
            status: 403,
        });
        expect(endings()).toEqual([]);
        expect(await ending(groupId)).toBe(false);
    });

    test('a plan already ending is not cancelled again, and only one that is ending resumes', async () => {
        const { payer, groupId } = await familyOnPlan();
        await expect(billing.resumeGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 409,
        });
        expect(endings()).toEqual([]);
        await billing.cancelGroupPlan(payer, groupId);
        polar.calls = [];
        await expect(billing.cancelGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 409,
        });
        expect(endings()).toEqual([]);
        expect(await ending(groupId)).toBe(true);
    });

    test('a payer who left can still cancel, but not resume a plan for a family they are not in', async () => {
        const { payer, groupId } = await familyOnPlan({ members: 1 });
        await setTestMember({ groupId, userId: payer.id, state: 'left' });
        await billing.cancelGroupPlan(payer, groupId);
        expect(await ending(groupId)).toBe(true);
        polar.calls = [];
        await expect(billing.resumeGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 404,
        });
        expect(endings()).toEqual([]);
        expect(await ending(groupId)).toBe(true);
    });

    test('Polar down changes nothing; Polar refusing is said as a refusal; a lost answer is read back', async () => {
        const { payer, groupId, subscription } = await familyOnPlan();
        polar.cancelFailures = 1;
        await expect(billing.cancelGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 503,
        });
        expect(await ending(groupId)).toBe(false);

        polar.cancelRefusal = { status: 403, error: 'AlreadyCanceledSubscription' };
        await expect(billing.cancelGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 409,
        });
        expect(await ending(groupId)).toBe(false);
        polar.cancelRefusal = null;

        // Polar kept the change but the answer never came: the page is told it failed, and
        // the reconcile after it has written what Polar holds, so the next look is right.
        polar.cancelAnswerLost = true;
        await expect(billing.cancelGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 503,
        });
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(await ending(groupId)).toBe(true);
    });

    const BUSY = 'This plan is already changing. Try again in a moment.';

    test('a cancel or resume while another change holds the plan is told to try again, and Polar isn’t asked', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ units: 7 });
        // A raise (or the dissolve job) holds the family's one plan-change claim.
        const claim = await billingRepository.claimPlanChange(subscription.id, 60_000);
        expect(claim).not.toBeNull();
        await expect(billing.cancelGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message: BUSY,
        });
        expect(endings()).toEqual([]);
        expect(await ending(groupId)).toBe(false);
        await billingRepository.releasePlanChange(subscription.id, claim!);
        await billing.cancelGroupPlan(payer, groupId);
        polar.calls = [];
        const again = await billingRepository.claimPlanChange(subscription.id, 60_000);
        await expect(billing.resumeGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message: BUSY,
        });
        expect(endings()).toEqual([]);
        expect(await ending(groupId)).toBe(true);
        await billingRepository.releasePlanChange(subscription.id, again!);
    });

    test('Polar’s SubscriptionLocked, while the bank holds a charge, is the same try-again answer', async () => {
        const { payer, groupId } = await familyOnPlan();
        polar.cancelRefusal = { status: 409, error: 'SubscriptionLocked' };
        await expect(billing.cancelGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 409,
            message: BUSY,
        });
        expect(await ending(groupId)).toBe(false);
    });

    test('a dissolved family’s plan is never resumed from here, even by its payer', async () => {
        const { payer, groupId } = await familyOnPlan();
        await billing.cancelGroupPlan(payer, groupId);
        expect(await groupsRepository.leaveGroup(groupId, payer.id)).toEqual({
            status: 'dissolved',
        });
        polar.calls = [];
        await expect(billing.resumeGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 404,
        });
        expect(endings()).toEqual([]);
        expect(await ending(groupId)).toBe(true);
    });

    /* The payer holds only `billing`, so another `billing` and `members` holder lets them leave. */
    async function payerWhoCanLeave() {
        const family = await familyOnPlan({ members: 1 });
        await setTestMember({
            groupId: family.groupId,
            userId: family.payer.id,
            state: 'active',
            roles: ['billing'],
        });
        await setTestMember({
            groupId: family.groupId,
            userId: family.others[0]!.userId,
            state: 'active',
            roles: ['billing', 'members'],
        });
        await billing.cancelGroupPlan(family.payer, family.groupId);
        polar.calls = [];
        return family;
    }

    test('a payer who leaves just before a resume takes the claim is never billed again', async () => {
        const { payer, groupId, subscription } = await payerWhoCanLeave();
        const claim = billingRepository.claimPlanChange;
        // Past the resume's first checks: the payer leaves, then the claim is taken.
        const spy = vi
            .spyOn(billingRepository, 'claimPlanChange')
            .mockImplementationOnce(async (...args) => {
                expect(await groupsRepository.leaveGroup(groupId, payer.id)).toEqual({
                    status: 'left',
                });
                return claim(...args);
            });
        try {
            await expect(billing.resumeGroupPlan(payer, groupId)).rejects.toMatchObject({
                status: 404,
            });
        } finally {
            spy.mockRestore();
        }
        expect(endings()).toEqual([]);
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(await ending(groupId)).toBe(true);
    });

    test('a payer who tries to leave while a resume is at Polar is told to wait, and stays', async () => {
        const { payer, groupId, subscription } = await payerWhoCanLeave();
        let leave: unknown = null;
        polar.beforeCancel = async () => {
            leave = await groupsRepository.leaveGroup(groupId, payer.id);
        };
        await billing.resumeGroupPlan(payer, groupId);
        expect(leave).toEqual({ status: 'busy' });
        expect(subscription.cancel_at_period_end).toBe(false);
        expect(await ending(groupId)).toBe(false);
        const members = await groupsRepository.listMembers(groupId);
        expect(members.find((member) => member.userId === payer.id)?.state).toBe('active');
    });

    test('a family with no live plan has nothing to cancel', async () => {
        const { payer, groupId, subscription } = await familyOnPlan();
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        polar.calls = [];
        await expect(billing.cancelGroupPlan(payer, groupId)).rejects.toMatchObject({
            status: 404,
        });
        expect(endings()).toEqual([]);
    });
});

describe('a renewing family plan whose payer is no longer in the family', () => {
    const setToEnd = () =>
        polar.calls.filter((call) => call.includes('"cancel_at_period_end":true'));
    /* The worker: every queued job, in order. */
    async function runCancelJobs() {
        const outcomes = [];
        for (const groupId of cancelJobs.splice(0))
            outcomes.push(await billing.cancelDissolvedPlan(groupId));
        return outcomes;
    }
    /* The payer holds only `billing`, so another `billing` and `members` holder lets them leave. */
    async function payerWhoCanLeave() {
        const family = await familyOnPlan({ members: 1 });
        await setTestMember({
            groupId: family.groupId,
            userId: family.payer.id,
            state: 'active',
            roles: ['billing'],
        });
        await setTestMember({
            groupId: family.groupId,
            userId: family.others[0]!.userId,
            state: 'active',
            roles: ['billing', 'members'],
        });
        return family;
    }

    test('a resume Polar kept but whose reconcile failed, then the payer leaving: the plan is set to end again', async () => {
        const { payer, groupId, subscription } = await payerWhoCanLeave();
        await billing.cancelGroupPlan(payer, groupId);
        // Polar resumes it; the reconcile after it fails, so the mirror still says it ends.
        polar.beforeCancel = async () => {
            polar.unauthorized = true;
        };
        await expect(billing.resumeGroupPlan(payer, groupId)).rejects.toBeTruthy();
        polar.unauthorized = false;
        expect(subscription.cancel_at_period_end).toBe(false);
        // The payer leaves on that stale reading.
        expect(await groupsRepository.leaveGroup(groupId, payer.id)).toEqual({ status: 'left' });
        polar.calls = [];
        cancelJobs.length = 0;
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([groupId]);
        await runCancelJobs();
        expect(setToEnd()).toEqual([
            `subscriptions.update:${subscription.id}:{"cancel_at_period_end":true}`,
        ]);
        expect(subscription).toMatchObject({ cancel_at_period_end: true, status: 'active' });
        // Nothing revoked, nothing refunded: they keep what they paid for.
        expect(polar.calls.filter((call) => /revoke|refunds\./.test(call))).toEqual([]);
        expect(planEndingMail).toEqual([
            expect.objectContaining({ to: payer.email, reason: 'payer-left' }),
        ]);
    });

    test('a payer who left and resumes in the portal has the plan set to end again, mailed once a period', async () => {
        const { payer, groupId, subscription } = await payerWhoCanLeave();
        await billing.cancelGroupPlan(payer, groupId);
        expect(await groupsRepository.leaveGroup(groupId, payer.id)).toEqual({ status: 'left' });
        // Resumed at Polar, outside HushOS.
        subscription.cancel_at_period_end = false;
        polar.calls = [];
        cancelJobs.length = 0;
        await billing.reconcileGroup(groupId);
        await runCancelJobs();
        expect(setToEnd()).toHaveLength(1);
        expect(subscription.cancel_at_period_end).toBe(true);
        // Resumed again the same period: set to end again, but not mailed twice.
        subscription.cancel_at_period_end = false;
        await billing.reconcileGroup(groupId);
        await runCancelJobs();
        expect(setToEnd()).toHaveLength(2);
        expect(planEndingMail).toHaveLength(1);
    });

    test('a setting to end that keeps failing close to the renewal reaches the operators’ list', async () => {
        const { payer, groupId, subscription } = await payerWhoCanLeave();
        await billing.cancelGroupPlan(payer, groupId);
        expect(await groupsRepository.leaveGroup(groupId, payer.id)).toEqual({ status: 'left' });
        // Resumed in the portal, renewing in 30 hours; then Polar refuses every call.
        subscription.cancel_at_period_end = false;
        subscription.current_period_end = new Date(Date.now() + 30 * HOUR).toISOString();
        await billing.reconcileGroup(groupId);
        polar.unauthorized = true;
        await expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeInstanceOf(
            billing.BillingError,
        );
        expect(
            (await billingRepository.listGivenUpReissues()).map((row) => [
                row.subscriptionId,
                row.reason,
            ]),
        ).toEqual([[subscription.id, 'dissolved-failing']]);
        polar.unauthorized = false;
    });

    test('a payer still in the family keeps a renewing plan as it is', async () => {
        const { groupId, subscription } = await payerWhoCanLeave();
        polar.calls = [];
        cancelJobs.length = 0;
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([]);
        expect(await billing.cancelDissolvedPlan(groupId)).toEqual({
            cancelled: 0,
            refused: 0,
            revoked: 0,
        });
        expect(setToEnd()).toEqual([]);
        expect(subscription.cancel_at_period_end).toBe(false);
        expect(planEndingMail).toEqual([]);
    });
});

describe('family tiers', () => {
    const updates = () => polar.calls.filter((call) => call.startsWith('subscriptions.update'));
    const pool = async (groupId: string) =>
        (await billingRepository.getGroupPool(groupId))?.quotaBytes ?? null;
    const live = (groupId: string) => billingRepository.getLiveGroupSubscription(groupId);

    test('an upgrade changes the product now with invoice proration, and the pool grows at once', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        const result = await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        expect(updates()).toEqual([
            `subscriptions.update:${subscription.id}:${JSON.stringify({ product_id: MAX_FAMILY, proration_behavior: 'invoice' })}`,
        ]);
        expect(result).toMatchObject({ when: 'now', url: null });
        expect(subscription.product_id).toBe(MAX_FAMILY);
        expect(await pool(groupId)).toBe(MAX_POOL);
        const summary = await priced(Promise.resolve(result.billing));
        expect(summary.subscription).toMatchObject({
            productId: MAX_FAMILY,
            productName: 'Family Max (monthly)',
            quotaBytes: MAX_POOL.toString(),
            pendingProductId: null,
        });
        expect(summary.storage?.quotaBytes).toBe(MAX_POOL.toString());
    });

    test('a downgrade is scheduled for the renewal, recorded, and applies only then', async () => {
        const { payer, groupId, subscription, areaIds } = await familyOnPlan({
            product: MAX_FAMILY,
        });
        await setTestUsedBytes(areaIds[0]!, 100n * GIB);
        const result = await billing.changeGroupPlan(payer, groupId, PLUS);
        expect(result.when).toBe('renewal');
        expect(updates()).toEqual([
            `subscriptions.update:${subscription.id}:${JSON.stringify({ product_id: PLUS, proration_behavior: 'next_period' })}`,
        ]);
        // Nothing changes before the renewal: the family keeps what it paid for.
        expect(subscription.product_id).toBe(MAX_FAMILY);
        expect(await pool(groupId)).toBe(MAX_POOL);
        expect(await live(groupId)).toMatchObject({
            productId: MAX_FAMILY,
            pendingProductId: PLUS,
            intendedProductId: PLUS,
        });
        expect((await priced(Promise.resolve(result.billing))).subscription?.pendingProductId).toBe(
            PLUS,
        );
        // The renewal: Polar applies the pending update and starts a period on Family Plus.
        subscription.product_id = PLUS;
        subscription.pending_update = null;
        subscription.current_period_start = new Date().toISOString();
        subscription.current_period_end = new Date(Date.now() + 30 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(PLUS_POOL);
        expect(await live(groupId)).toMatchObject({
            productId: PLUS,
            pendingProductId: null,
            intendedProductId: null,
        });
    });

    test('a downgrade is refused while the family stores more than the smaller pool, and says how much to free', async () => {
        const { payer, groupId, areaIds } = await familyOnPlan({ product: PRO_FAMILY });
        // 1.2 TB in the folders: Family Plus has 800 GB, so 428.8 GB must go first.
        await setTestUsedBytes(areaIds[0]!, (12n * 1024n * GIB) / 10n);
        await expect(billing.changeGroupPlan(payer, groupId, PLUS)).rejects.toMatchObject({
            status: 409,
            message: 'The family uses 1.2 TB, more than Family Plus holds. Free 429 GB first.',
        });
        // One byte over: refused, and the amount to free rounds up to a whole GB, never to nothing.
        await setTestUsedBytes(areaIds[0]!, PLUS_POOL + 1n);
        await expect(billing.changeGroupPlan(payer, groupId, PLUS)).rejects.toMatchObject({
            status: 409,
            message: expect.stringContaining('Free 1 GB first'),
        });
        expect(updates()).toEqual([]);
        expect((await live(groupId))?.intendedProductId).toBeNull();
        // Exactly the smaller pool fits.
        await setTestUsedBytes(areaIds[0]!, PLUS_POOL);
        expect((await billing.changeGroupPlan(payer, groupId, PLUS)).when).toBe('renewal');
    });

    test('a downgrade needs room for files, not for their earlier versions', async () => {
        const { payer, groupId, areaIds } = await familyOnPlan({ product: PRO_FAMILY });
        const stores = (files: bigint) =>
            setTestUsedBytes(areaIds[0]!, PLUS_POOL + 200n * GIB, files);
        const move = () => billing.changeGroupPlan(payer, groupId, PLUS);
        versions.kept = true;
        try {
            await stores(PLUS_POOL + 1n);
            await expect(move()).rejects.toMatchObject({
                status: 409,
                message: 'The family uses 801 GB, more than Family Plus holds. Free 1 GB first.',
            });
            await stores(PLUS_POOL);
            const { storage } = await billing.getGroupBilling(payer, groupId);
            expect(storage).toMatchObject({
                usedBytes: (PLUS_POOL + 200n * GIB).toString(),
                filesBytes: PLUS_POOL.toString(),
            });
            versions.kept = false;
            await expect(move()).rejects.toMatchObject({ status: 409 });
            versions.kept = true;
            expect((await move()).when).toBe('renewal');
        } finally {
            versions.kept = false;
        }
    });

    test('a downgrade counts members’ own files with the family folders', async () => {
        const { payer, groupId, areaIds, others } = await familyOnPlan({
            product: PRO_FAMILY,
            members: 1,
        });
        // 100 GB in the folders and 750 GB of one member's own: 850 GB against Plus's 800 GB.
        await setTestUsedBytes(areaIds[0]!, 100n * GIB);
        await setTestUsedBytes(others[0]!.workspaceId, 750n * GIB);
        await expect(billing.changeGroupPlan(payer, groupId, PLUS)).rejects.toMatchObject({
            status: 409,
            message: 'The family uses 850 GB, more than Family Plus holds. Free 50 GB first.',
        });
        expect(updates()).toEqual([]);
        await setTestUsedBytes(others[0]!.workspaceId, 700n * GIB);
        expect((await billing.changeGroupPlan(payer, groupId, PLUS)).when).toBe('renewal');
    });

    test('places carry over both ways, and a move never touches the seats', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 7,
            members: 6,
        });
        expect(await seatLimit(groupId)).toBe(7);
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        expect(subscription.units).toBe(7);
        expect(await seatLimit(groupId)).toBe(7);
        // Seven places on Max: the base and three members past the four included.
        expect(subscription.amount).toBe(3000 + 3 * 150);
        await billing.changeGroupPlan(payer, groupId, PLUS);
        expect(subscription).toMatchObject({ units: 7, pending_update: { product_id: PLUS } });
        expect(await seatLimit(groupId)).toBe(7);
        expect(await groupsRepository.seatsUsed(groupId)).toBe(7);
    });

    test('a place purchase and an upgrade at once: whichever comes second is refused', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 4,
            members: 3,
        });
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        // A place is asked for while Polar is taking the upgrade.
        polar.beforeProductChange = async () => {
            expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'busy' });
        };
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        expect(subscription).toMatchObject({ product_id: MAX_FAMILY, units: 4 });
        expect(raises().filter((call) => call.includes('"units"'))).toEqual([]);
        // And an upgrade asked for while Polar is taking a raise.
        const other = await familyOnPlan({ product: PLUS, units: 4, members: 3 });
        await setTestMember({
            groupId: other.groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        polar.beforeRaise = async () => {
            await expect(
                billing.changeGroupPlan(other.payer, other.groupId, MAX_FAMILY),
            ).rejects.toMatchObject({
                status: 409,
                message: 'This plan is already changing. Try again in a moment.',
            });
        };
        expect(await billing.ensureGroupSeat(other.groupId, other.payer.id)).toEqual({
            status: 'ok',
        });
        expect(other.subscription).toMatchObject({ product_id: PLUS, units: 5 });
        // Both done, the claim is free again.
        expect((await live(other.groupId))?.changeClaimUntil).toBeNull();
    });

    test('an admission that buys a place keeps a scheduled downgrade, and nothing is sent again', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 4,
            members: 3,
        });
        await billing.changeGroupPlan(payer, groupId, PLUS);
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        polar.calls = [];
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
        // The raise drops only Polar's pending units (T1): the move to Family Plus survives.
        expect(updates()).toEqual([
            `subscriptions.update:${subscription.id}:${JSON.stringify({ units: 5, proration_behavior: 'invoice' })}`,
        ]);
        expect(subscription).toMatchObject({
            product_id: PRO_FAMILY,
            units: 5,
            pending_update: { product_id: PLUS },
        });
        expect(await seatLimit(groupId)).toBe(5);
    });

    test('a move Polar lost is re-issued by reconcile; a refusal is queued and the retry puts it in place', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        await billing.changeGroupPlan(payer, groupId, PLUS);
        const queued: string[] = [];
        billing.setCutRetryQueue(async (id) => queued.push(id));
        // Lost at Polar (support cleared it, say); asking for it again fails once.
        subscription.pending_update = null;
        const update = fakeClient.subscriptions.update.bind(fakeClient.subscriptions);
        let failures = 1;
        fakeClient.subscriptions.update = async (id, body) => {
            if (body.proration_behavior === 'next_period' && 'product_id' in body && failures-- > 0)
                throw new PolarClientError(503, { error: 'ServiceUnavailable' });
            return update(id, body);
        };
        try {
            await billing.reconcileGroup(groupId);
        } finally {
            fakeClient.subscriptions.update = update;
        }
        expect(subscription.pending_update ?? null).toBeNull();
        expect(queued).toEqual([groupId]);
        expect((await live(groupId))?.intendedProductId).toBe(PLUS);
        await billing.reissueCut(groupId);
        expect(subscription.pending_update).toMatchObject({ product_id: PLUS });
        // Asked again with the move in place, nothing more is sent.
        polar.calls = [];
        await billing.reissueCut(groupId);
        expect(updates()).toEqual([]);
    });

    test('a scheduled cut survives a downgrade, an upgrade and a withdrawn move', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 8,
        });
        await billing.setGroupUnits(payer, groupId, 6);
        await billing.changeGroupPlan(payer, groupId, PLUS);
        expect(subscription.pending_update).toMatchObject({ units: 6, product_id: PLUS });
        // Keeping Family Pro clears Polar's whole pending update; the cut is asked for again.
        expect((await billing.changeGroupPlan(payer, groupId, PRO_FAMILY)).when).toBe('kept');
        expect(subscription.pending_update).toMatchObject({ units: 6, product_id: null });
        expect(await live(groupId)).toMatchObject({ intendedProductId: null, intendedUnits: 6 });
        // An upgrade drops the whole pending update (T1); the cut comes back, at the new tier.
        await billing.changeGroupPlan(payer, groupId, PLUS);
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        // The upgrade replaced the move to Family Plus: that is not asked for again.
        expect(subscription).toMatchObject({
            product_id: MAX_FAMILY,
            units: 8,
            pending_update: { units: 6, product_id: null },
        });
        expect((await live(groupId))?.intendedProductId).toBeNull();
        expect(await seatLimit(groupId)).toBe(6);
    });

    test('a renewal is billed at what the payer chose, and reconciles settle with no further writes', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 8,
        });
        await billing.setGroupUnits(payer, groupId, 6);
        await billing.changeGroupPlan(payer, groupId, PLUS);
        const renewal = () =>
            planAmount(
                subscription.pending_update?.product_id ?? subscription.product_id,
                subscription.pending_update?.units ?? subscription.units ?? 0,
                'usd',
            );
        // Family Plus at six places, not Family Pro at eight (2600) nor either one alone.
        expect(renewal()).toBe(1000 + 2 * 150);
        // Polar loses all of it (the dashboard, support): one reconcile puts back both parts...
        subscription.pending_update = null;
        polar.calls = [];
        await billing.reconcileGroup(groupId);
        expect(updates()).toEqual([
            `subscriptions.update:${subscription.id}:${JSON.stringify({ product_id: PLUS, proration_behavior: 'next_period' })}`,
            `subscriptions.update:${subscription.id}:${JSON.stringify({ units: 6, proration_behavior: 'next_period' })}`,
        ]);
        expect(renewal()).toBe(1300);
        // ...and the deliveries those writes cause, and any later, send nothing.
        polar.calls = [];
        for (let delivery = 0; delivery < 3; delivery++)
            await billing.handleWebhook(
                await signedWebhook({
                    type: 'subscription.updated',
                    data: { id: subscription.id, customer: { external_id: `group:${groupId}` } },
                }),
            );
        expect(
            polar.calls.filter((call) => call.startsWith('customers.getStateExternal')),
        ).toHaveLength(3);
        expect(updates()).toEqual([]);
        expect(renewal()).toBe(1300);
    });

    test('a pending update that never settles is re-issued once per guard window, never per delivery', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        polar.ignoresMoves = true;
        await billing.changeGroupPlan(payer, groupId, PLUS);
        expect(subscription.pending_update ?? null).toBeNull();
        const delivery = async () =>
            billing.handleWebhook(
                await signedWebhook({
                    type: 'customer.state_changed',
                    data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
                }),
            );
        polar.calls = [];
        // The first delivery re-issues; that write's own deliveries, and more, write nothing.
        for (let index = 0; index < 4; index++) await delivery();
        expect(updates()).toHaveLength(1);
        // Past the guard the next reconcile asks once more.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + 16 * 60_000);
        try {
            polar.calls = [];
            await delivery();
            await delivery();
            expect(updates()).toHaveLength(1);
        } finally {
            clock.mockRestore();
        }
    });

    test('the plan is changed by its payer only, and an upgrade needs them in the family', async () => {
        const { payer, groupId, others } = await familyOnPlan({
            product: PRO_FAMILY,
            members: 1,
        });
        const manager = userOf(others[0]!);
        await expect(billing.changeGroupPlan(manager, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 403,
        });
        // A payer who has left the family may pay for less, never for more.
        await setTestMember({ groupId, userId: payer.id, state: 'left' });
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 404,
        });
        expect(updates()).toEqual([]);
        expect((await billing.changeGroupPlan(payer, groupId, PLUS)).when).toBe('renewal');
    });

    test('refused: another billing period, a plan set to end or overdue, an unconfirmed charge, the same plan', async () => {
        // A bigger tier billed yearly is still another billing period.
        const monthly = await familyOnPlan({ product: PLUS });
        await expect(
            billing.changeGroupPlan(monthly.payer, monthly.groupId, PRO_YEARLY),
        ).rejects.toMatchObject({
            status: 400,
            message: expect.stringMatching(/between monthly and yearly/),
        });
        expect(monthly.subscription.product_id).toBe(PLUS);
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        await expect(billing.changeGroupPlan(payer, groupId, PRO_YEARLY)).rejects.toMatchObject({
            status: 400,
        });
        await expect(billing.changeGroupPlan(payer, groupId, PRO_FAMILY)).rejects.toMatchObject({
            status: 409,
            message: 'The family is already on that plan.',
        });
        // The single plan from before the tiers is no longer offered beside them.
        await expect(billing.changeGroupPlan(payer, groupId, FAMILY)).rejects.toMatchObject({
            status: 404,
        });
        subscription.cancel_at_period_end = true;
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(/set to end/),
        });
        subscription.cancel_at_period_end = false;
        subscription.status = 'past_due';
        await expect(billing.changeGroupPlan(payer, groupId, PLUS)).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(/didn’t go through/),
        });
        subscription.status = 'active';
        expect(updates()).toEqual([]);
        // A raise the bank hasn't confirmed: no second charge on top of it.
        polar.raiseLeavesOrder = true;
        await billing.setGroupUnits(payer, groupId, 5);
        polar.raiseLeavesOrder = false;
        polar.calls = [];
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(/hasn’t confirmed/),
        });
        expect(updates()).toEqual([]);
    });

    test('a declined upgrade changes nothing; one the bank must confirm goes to the portal', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.raiseRefusal = { error: 'PaymentFailed', detail: 'card_error' };
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 402,
            code: 'declined',
            message: expect.stringMatching(/plan didn’t change/),
        });
        expect(subscription.product_id).toBe(PLUS);
        expect(await pool(groupId)).toBe(PLUS_POOL);
        polar.raiseRefusal = { error: 'PaymentActionRequired', detail: 'action' };
        expect(await billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).toMatchObject({
            confirmPayment: true,
            url: expect.stringContaining(payer.id),
        });
        expect(await pool(groupId)).toBe(PLUS_POOL);
        // Polar took the change but its order waits for the bank: the portal, and no bigger pool.
        polar.raiseRefusal = null;
        polar.raiseLeavesOrder = true;
        expect(await billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).toMatchObject({
            confirmPayment: true,
            when: 'now',
        });
        expect(subscription.product_id).toBe(MAX_FAMILY);
        expect(await pool(groupId)).toBe(PLUS_POOL);
    });

    test(
        'an upgrade Polar charges a moment after answering starts now, with no bank step',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
            // As the sandbox showed: the order is pending when Polar answers, paid 1.5 s later.
            polar.chargeSettlesInMs = 1500;
            const result = await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
            expect(result).toMatchObject({ when: 'now', url: null });
            expect(result).not.toHaveProperty('confirmPayment');
            expect(subscription.product_id).toBe(MAX_FAMILY);
            expect(await live(groupId)).toMatchObject({
                paidProductId: MAX_FAMILY,
                paidQuotaBytes: MAX_POOL,
            });
            expect(await pool(groupId)).toBe(MAX_POOL);
        },
    );

    test(
        'an upgrade whose charge still waits after the settle window goes to the bank, without holding the request long',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId } = await familyOnPlan({ product: PLUS });
            polar.raiseLeavesOrder = true;
            const started = performance.now();
            expect(await billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).toMatchObject({
                confirmPayment: true,
                url: expect.stringContaining(payer.id),
            });
            expect(performance.now() - started).toBeLessThan(10_000);
            expect(await pool(groupId)).toBe(PLUS_POOL);
        },
    );

    test(
        'an upgrade paid during the wait starts now even after a sync wrote it pending meanwhile',
        {
            timeout: 30_000,
        },
        async () => {
            billing.setSettleDelays(undefined);
            const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
            polar.chargeSettlesInMs = 3000;
            const changing = billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
            // Polar has the change; a delivery's sync lands while its order still waits, and is
            // written with a newer reading than Polar's answer to the change.
            await vi.waitFor(() => expect(subscription.product_id).toBe(MAX_FAMILY));
            await billing.reconcileGroup(groupId);
            expect((await live(groupId))?.paidProductId).toBe(PLUS);
            const result = await changing;
            expect(result).not.toHaveProperty('confirmPayment');
            expect(await live(groupId)).toMatchObject({ paidProductId: MAX_FAMILY });
            expect(await pool(groupId)).toBe(MAX_POOL);
        },
    );

    test('an upgrade whose answer is lost after Polar made it is answered from what Polar holds', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.changeAnswerLost = true;
        const result = await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        expect(result).toMatchObject({ when: 'now', url: null });
        expect(result).not.toHaveProperty('confirmPayment');
        expect(subscription.product_id).toBe(MAX_FAMILY);
        expect(await live(groupId)).toMatchObject({ paidProductId: MAX_FAMILY });
        expect(await pool(groupId)).toBe(MAX_POOL);
    });

    test('an unpaid upgrade keeps the old pool; once its order is paid, the new one', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 5,
        });
        polar.raiseLeavesOrder = true;
        const result = await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.raiseLeavesOrder = false;
        expect(result).toMatchObject({
            confirmPayment: true,
            url: expect.stringContaining(payer.id),
        });
        expect(subscription.product_id).toBe(MAX_FAMILY);
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        expect(await live(groupId)).toMatchObject({
            productId: MAX_FAMILY,
            paidProductId: PRO_FAMILY,
            paidQuotaBytes: FAMILY_POOL,
            paidUnits: 5,
        });
        expect((await priced(Promise.resolve(result.billing))).subscription?.paidProductId).toBe(
            PRO_FAMILY,
        );
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        // A newer paid order for Family Max that pays for no tier (a one-off purchase): nothing.
        polar.orders.push({
            id: 'order_purchase',
            subscription_id: subscription.id,
            status: 'paid',
            due_amount: 0,
            created_at: new Date(Date.now() + 60_000).toISOString(),
            product_id: MAX_FAMILY,
            billing_reason: 'purchase',
        });
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        polar.orders.pop();
        // Orders that can't be read change nothing either way.
        polar.ordersFail = true;
        await billing.reconcileGroup(groupId);
        expect(await live(groupId)).toMatchObject({ paidProductId: PRO_FAMILY });
        polar.ordersFail = false;
        // Paid: the bigger pool now.
        for (const order of polar.orders) order.status = 'paid';
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(MAX_POOL);
        expect(await live(groupId)).toMatchObject({ paidProductId: MAX_FAMILY, paidUnits: 5 });
    });

    test('a paid renewal of the bigger tier gives it, though the change order still waits', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.raiseLeavesOrder = true;
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.raiseLeavesOrder = false;
        expect(await pool(groupId)).toBe(PLUS_POOL);
        // The period ends on Family Max and its renewal is paid; the change order never was.
        renew(subscription, MAX_FAMILY);
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(MAX_POOL);
        expect(await live(groupId)).toMatchObject({
            paidProductId: MAX_FAMILY,
            tierMismatchSince: null,
        });
    });

    test('a partial refund keeps the tier; a refund in full falls back to the order paid before', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PLUS });
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        expect(await pool(groupId)).toBe(MAX_POOL);
        const upgrade = polar.orders.find((order) => order.product_id === MAX_FAMILY)!;
        // A goodwill credit of 3.00 of the 10.00: the upgrade still pays for Family Max.
        upgrade.status = 'partially_refunded';
        upgrade.refunded_amount = 300;
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(MAX_POOL);
        // Refunded whole (support, a dispute): back to Family Plus's pool, by either sign.
        upgrade.refunded_amount = 1000;
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(PLUS_POOL);
        upgrade.refunded_amount = 0;
        upgrade.status = 'refunded';
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(PLUS_POOL);
        expect(await live(groupId)).toMatchObject({ productId: MAX_FAMILY, paidProductId: PLUS });
        // And nothing paid at all once the checkout is refunded too.
        polar.checkoutOrders[0]!.status = 'refunded';
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(0n);
    });

    test('a second upgrade is refused while the first waits for the bank; a downgrade is not', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.raiseLeavesOrder = true;
        await billing.changeGroupPlan(payer, groupId, PRO_FAMILY);
        polar.raiseLeavesOrder = false;
        polar.calls = [];
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(/hasn’t confirmed/),
        });
        expect(updates()).toEqual([]);
        expect(subscription.product_id).toBe(PRO_FAMILY);
        expect(await pool(groupId)).toBe(PLUS_POOL);
    });

    test('an upgrade left unpaid past seven days is reverted at the period end; the revert goes if it is paid', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.raiseLeavesOrder = true;
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.raiseLeavesOrder = false;
        // Six days: not yet, though another order (a raise's) has waited eight. The upgrade's
        // order was made six days ago.
        const upgrade = polar.orders.find((order) => order.product_id === MAX_FAMILY)!;
        await rawSql(
            `update group_billing_subscriptions set tier_mismatch_since = null where group_id = '${groupId}'`,
        );
        upgrade.created_at = new Date(Date.now() - 6 * DAY).toISOString();
        polar.orders.push({
            id: 'order_raise',
            subscription_id: subscription.id,
            status: 'pending',
            due_amount: 235,
            created_at: new Date(Date.now() - 8 * DAY).toISOString(),
            product_id: PLUS,
        });
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update?.product_id ?? null).toBeNull();
        polar.orders.pop();
        upgrade.created_at = new Date(Date.now() - 8 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        // Renews on Family Plus, the tier paid for, never on the unpaid Family Max.
        expect(subscription).toMatchObject({
            product_id: MAX_FAMILY,
            pending_update: { product_id: PLUS },
        });
        expect(await live(groupId)).toMatchObject({
            intendedProductId: PLUS,
            intendedProductStale: true,
        });
        expect(await pool(groupId)).toBe(PLUS_POOL);
        // Paid after all: the revert is withdrawn and Family Max is the family's.
        upgrade.status = 'paid';
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update ?? null).toBeNull();
        expect(await live(groupId)).toMatchObject({
            intendedProductId: null,
            paidProductId: MAX_FAMILY,
            tierMismatchSince: null,
        });
        expect(await pool(groupId)).toBe(MAX_POOL);
    });

    test('no place is bought while an upgrade waits for the bank', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 4,
            members: 3,
        });
        polar.raiseLeavesOrder = true;
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.raiseLeavesOrder = false;
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        polar.calls = [];
        // An admission is told the upgrade comes first, with the portal to confirm it in.
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({
            status: 'upgrade-waiting',
            url: `https://polar.test/portal/${polar.customers.get(`group:${groupId}`)?.id}/${payer.id}`,
        });
        // The payer's own raise is refused outright: nothing went to Polar, so there is
        // nothing of it to confirm, and the portal would only show the upgrade's charge.
        polar.sessions = [];
        await expect(billing.setGroupUnits(payer, groupId, 6)).rejects.toMatchObject({
            status: 409,
            message: 'Confirm the plan change with your bank first.',
        });
        expect(raises()).toEqual([]);
        expect(polar.sessions).toEqual([]);
        expect(subscription.units).toBe(4);
    });

    test('a revert withdrawal Polar refuses keeps its record, and the retry withdraws it', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.raiseLeavesOrder = true;
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.raiseLeavesOrder = false;
        const order = polar.orders.find((candidate) => candidate.product_id === MAX_FAMILY)!;
        // Its order made eight days ago.
        order.created_at = new Date(Date.now() - 8 * DAY).toISOString();
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update).toMatchObject({ product_id: PLUS });
        // Paid after all; clearing the revert at Polar fails once.
        order.status = 'paid';
        const queued: string[] = [];
        billing.setCutRetryQueue(async (id) => queued.push(id));
        const update = fakeClient.subscriptions.update.bind(fakeClient.subscriptions);
        let failures = 1;
        fakeClient.subscriptions.update = async (id, body) => {
            if ('pending_update' in body && failures-- > 0)
                throw new PolarClientError(503, { error: 'ServiceUnavailable' });
            return update(id, body);
        };
        try {
            await billing.reconcileGroup(groupId);
        } finally {
            fakeClient.subscriptions.update = update;
        }
        expect(queued).toEqual([groupId]);
        expect(subscription.pending_update).toMatchObject({ product_id: PLUS });
        expect(await live(groupId)).toMatchObject({
            intendedProductId: PLUS,
            intendedProductStale: true,
        });
        // The retry job: Polar first, then the record.
        await billing.reissueCut(groupId);
        expect(subscription.pending_update ?? null).toBeNull();
        expect(await live(groupId)).toMatchObject({ intendedProductId: null });
        expect(await pool(groupId)).toBe(MAX_POOL);
    });

    test('a move dropped inside the guard window is re-sent when the window ends, before the renewal', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        await billing.changeGroupPlan(payer, groupId, PLUS);
        const queued: [string, number | undefined][] = [];
        billing.setCutRetryQueue(async (id, after) => queued.push([id, after]));
        const delivery = async () =>
            billing.handleWebhook(
                await signedWebhook({
                    type: 'customer.state_changed',
                    data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
                }),
            );
        // Lost once: the next delivery re-sends it.
        subscription.pending_update = null;
        await delivery();
        expect(subscription.pending_update).toMatchObject({ product_id: PLUS });
        // Lost again inside the window: nothing is sent, and a retry is queued for its end.
        subscription.pending_update = null;
        polar.calls = [];
        await delivery();
        expect(updates()).toEqual([]);
        expect(queued).toHaveLength(1);
        expect(queued[0]![0]).toBe(groupId);
        expect(queued[0]![1]).toBeGreaterThan(14 * 60);
        expect(queued[0]![1]).toBeLessThanOrEqual(15 * 60);
        // The retry runs when the window ends, before the period does.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + 15 * 60_000);
        try {
            await billing.reissueCut(groupId);
        } finally {
            clock.mockRestore();
        }
        expect(subscription.pending_update).toMatchObject({ product_id: PLUS });
        // The renewal applies it: Family Plus and its pool.
        subscription.product_id = PLUS;
        subscription.pending_update = null;
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(PLUS_POOL);
        expect((await live(groupId))?.intendedProductId).toBeNull();
    });

    test('deliveries inside the window queue one retry, however many arrive', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PRO_FAMILY });
        polar.ignoresMoves = true;
        await billing.changeGroupPlan(payer, groupId, PLUS);
        const queued: string[] = [];
        billing.setCutRetryQueue(async (id) => queued.push(id));
        const delivery = async () =>
            billing.handleWebhook(
                await signedWebhook({
                    type: 'customer.state_changed',
                    data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
                }),
            );
        polar.calls = [];
        for (let index = 0; index < 8; index++) await delivery();
        // One re-send, then the window: one retry queued for its end, not seven.
        expect(updates()).toHaveLength(1);
        expect(queued).toEqual([groupId]);
    });

    test('a Polar that never keeps the change is asked five times, then left to operators', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PRO_FAMILY });
        polar.ignoresMoves = true;
        await billing.changeGroupPlan(payer, groupId, PLUS);
        polar.calls = [];
        // The retry job, again and again (it isn't held back by the window).
        for (let index = 0; index < 10; index++) await billing.reissueCut(groupId);
        expect(updates()).toHaveLength(billing.MAX_REISSUES);
        expect((await live(groupId))?.reissueAttempts).toBe(billing.MAX_REISSUES);
        // Polar holds it at last: the count starts again.
        polar.ignoresMoves = false;
        const subscription = polar.subscriptions.get((await live(groupId))!.id)!;
        subscription.pending_update = {
            units: null,
            product_id: PLUS,
            applies_at: subscription.current_period_end,
        };
        await billing.reissueCut(groupId);
        expect((await live(groupId))?.reissueAttempts).toBe(0);
    });

    test('a place is refused while Polar holds an upgrade the row hasn’t caught up with', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 4,
            members: 3,
        });
        // Polar moved to Family Max and HushOS never wrote it (a write that failed).
        subscription.product_id = MAX_FAMILY;
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        polar.calls = [];
        // The upgrade the bank holds comes first: said as that, not as a place to confirm.
        expect((await billing.ensureGroupSeat(groupId, payer.id)).status).toBe('upgrade-waiting');
        expect(raises()).toEqual([]);
        expect(subscription.units).toBe(4);
    });

    test('an upgrade the bank must confirm, which Polar kept, is written as Polar holds it', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.raiseLeavesOrder = true;
        polar.raiseRefusal = { error: 'PaymentActionRequired', detail: 'action' };
        expect(await billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).toMatchObject({
            confirmPayment: true,
        });
        expect(subscription.product_id).toBe(MAX_FAMILY);
        expect(await live(groupId)).toMatchObject({
            productId: MAX_FAMILY,
            paidProductId: PLUS,
        });
        expect(await pool(groupId)).toBe(PLUS_POOL);
    });

    test('an upgrade whose write fails after Polar took it is reconciled at once', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PLUS });
        // The database refuses the first write of Family Max (a sequence survives the rollback).
        await rawSql(`
            create sequence if not exists test_fail_once;
            create or replace function test_fail_once() returns trigger language plpgsql as $$
            begin
                if new.product_id = '${MAX_FAMILY}' and nextval('test_fail_once') = 1 then
                    raise exception 'injected write failure';
                end if;
                return new;
            end $$;
            create trigger test_fail_once before update on group_billing_subscriptions
                for each row execute function test_fail_once();
        `);
        try {
            expect((await billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).when).toBe('now');
        } finally {
            await rawSql(`
                drop trigger if exists test_fail_once on group_billing_subscriptions;
                drop function if exists test_fail_once();
                drop sequence if exists test_fail_once;
            `);
        }
        expect(await live(groupId)).toMatchObject({
            productId: MAX_FAMILY,
            paidProductId: MAX_FAMILY,
        });
        expect(await pool(groupId)).toBe(MAX_POOL);
    });

    test('a first checkout unpaid past seven days is never "reverted" to itself', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        familySubscription(
            groupId,
            {
                product_id: PRO_FAMILY,
                units: 4,
                current_period_start: new Date(Date.now() - 8 * DAY).toISOString(),
            },
            'pending',
        );
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(0n);
        polar.calls = [];
        await billing.reconcileGroup(groupId);
        await billing.reconcileGroup(groupId);
        expect(updates()).toEqual([]);
        expect((await live(groupId))?.intendedProductId).toBeNull();
        // Paid: its pool.
        polar.checkoutOrders[0]!.status = 'paid';
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(FAMILY_POOL);
    });

    test('outages don’t count toward giving up; answers of 200 that Polar didn’t keep do', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PRO_FAMILY });
        await billing.changeGroupPlan(payer, groupId, PLUS);
        const subscription = polar.subscriptions.get((await live(groupId))!.id)!;
        subscription.pending_update = null;
        // Polar is down for ten tries: each throws, none counts.
        const update = fakeClient.subscriptions.update.bind(fakeClient.subscriptions);
        fakeClient.subscriptions.update = async () => {
            throw new PolarClientError(503, { error: 'ServiceUnavailable' });
        };
        try {
            for (let index = 0; index < 10; index++)
                await expect(billing.reissueCut(groupId)).rejects.toBeDefined();
        } finally {
            fakeClient.subscriptions.update = update;
        }
        expect((await live(groupId))?.reissueAttempts).toBe(0);
        // Up again, but keeping nothing: those count, and stop at the cap.
        polar.ignoresMoves = true;
        polar.calls = [];
        for (let index = 0; index < 10; index++) await billing.reissueCut(groupId);
        expect(updates()).toHaveLength(billing.MAX_REISSUES);
        expect((await live(groupId))?.reissueAttempts).toBe(billing.MAX_REISSUES);
    });

    test('giving up puts the family in front of operators until Polar holds the change', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PRO_FAMILY });
        polar.ignoresMoves = true;
        await billing.changeGroupPlan(payer, groupId, PLUS);
        expect(await billingRepository.listGivenUpReissues()).toEqual([]);
        for (let index = 0; index <= billing.MAX_REISSUES; index++)
            await billing.reissueCut(groupId);
        const subscriptionId = (await live(groupId))!.id;
        expect(await billingRepository.listGivenUpReissues()).toEqual([
            {
                groupId,
                subscriptionId,
                wanted: JSON.stringify({ units: null, product: PLUS }),
                reason: 'not-kept',
                since: expect.any(Date),
            },
        ]);
        // An operator sets it in Polar's dashboard: the next pass finds it held, and it goes.
        const subscription = polar.subscriptions.get(subscriptionId)!;
        subscription.pending_update = {
            units: null,
            product_id: PLUS,
            applies_at: subscription.current_period_end,
        };
        await billing.reissueCut(groupId);
        expect(await billingRepository.listGivenUpReissues()).toEqual([]);
        expect((await live(groupId))?.reissueAttempts).toBe(0);
    });

    test('a retry that can’t be queued lets its claim go, so the next one can', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        await billing.changeGroupPlan(payer, groupId, PLUS);
        let fail = true;
        const queued: string[] = [];
        billing.setCutRetryQueue(async (id) => {
            if (fail) throw new Error('queue billing.reissue-pending does not exist');
            queued.push(id);
        });
        const lose = async () => {
            subscription.pending_update = null;
            const update = fakeClient.subscriptions.update.bind(fakeClient.subscriptions);
            fakeClient.subscriptions.update = async () => {
                throw new PolarClientError(503, { error: 'ServiceUnavailable' });
            };
            try {
                await billing.reconcileGroup(groupId);
            } finally {
                fakeClient.subscriptions.update = update;
            }
        };
        await lose();
        expect((await live(groupId))?.reissueRetryAt).toBeNull();
        fail = false;
        await lose();
        expect(queued).toEqual([groupId]);
    });

    test('orders that can’t be read leave a paid tier in force', async () => {
        const { groupId } = await familyOnPlan({ product: PRO_FAMILY });
        polar.ordersFail = true;
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        expect((await live(groupId))?.paidProductId).toBe(PRO_FAMILY);
    });

    test('no upgrade goes on top of a product Polar holds and HushOS hasn’t seen paid', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        // Polar moved to Family Pro behind HushOS's back (a write that failed); the row says Plus.
        subscription.product_id = PRO_FAMILY;
        polar.calls = [];
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 409,
        });
        expect(updates()).toEqual([]);
    });

    test('the seven days run from when HushOS first saw an unpaid upgrade, whatever orders show', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        // The change's order isn't listed: only HushOS's own date can start the clock.
        polar.ordersLag = true;
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.ordersLag = false;
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update ?? null).toBeNull();
        await rawSql(
            `update group_billing_subscriptions set tier_mismatch_since = now() - interval '8 days' where group_id = '${groupId}'`,
        );
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update).toMatchObject({ product_id: PLUS });
    });

    test('a re-send Polar keeps starts the count again', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PRO_FAMILY });
        polar.ignoresMoves = true;
        await billing.changeGroupPlan(payer, groupId, PLUS);
        await billing.reissueCut(groupId);
        await billing.reissueCut(groupId);
        expect((await live(groupId))?.reissueAttempts).toBe(2);
        polar.ignoresMoves = false;
        await billing.reissueCut(groupId);
        expect((await live(groupId))?.reissueAttempts).toBe(0);
    });

    test('an old unpaid order for the same tier doesn’t start the clock on a fresh upgrade', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        // Months ago an upgrade to Family Max was never paid (and was reverted).
        polar.orders.push({
            id: 'order_old_max',
            subscription_id: subscription.id,
            status: 'pending',
            due_amount: 1000,
            created_at: new Date(Date.now() - 90 * DAY).toISOString(),
            product_id: MAX_FAMILY,
            billing_reason: 'subscription_update',
        });
        polar.raiseLeavesOrder = true;
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.raiseLeavesOrder = false;
        await billing.reconcileGroup(groupId);
        expect(subscription.pending_update ?? null).toBeNull();
        expect(Date.now() - (await live(groupId))!.tierMismatchSince!.getTime()).toBeLessThan(DAY);
    });

    test('a refund since the last reconcile is read before a place is bought', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PLUS,
            units: 4,
            members: 3,
        });
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        expect((await live(groupId))?.paidProductId).toBe(MAX_FAMILY);
        // Refunded at Polar; no delivery has arrived yet.
        const upgrade = polar.orders.find((order) => order.product_id === MAX_FAMILY)!;
        upgrade.status = 'refunded';
        upgrade.refunded_amount = 1000;
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        polar.calls = [];
        // The upgrade the bank holds comes first: said as that, not as a place to confirm.
        expect((await billing.ensureGroupSeat(groupId, payer.id)).status).toBe('upgrade-waiting');
        expect(raises()).toEqual([]);
        expect(subscription.units).toBe(4);
        expect((await live(groupId))?.paidProductId).toBe(PLUS);
    });

    test('an unpaid upgrade whose paid plan is no longer offered stays small and goes to operators', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        polar.raiseLeavesOrder = true;
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        polar.raiseLeavesOrder = false;
        polar.orders.find((order) => order.product_id === MAX_FAMILY)!.created_at = new Date(
            Date.now() - 8 * DAY,
        ).toISOString();
        const plus = polar.products.find((candidate) => candidate.id === PLUS)!;
        const clock = vi.spyOn(Date, 'now');
        catalogueClock += 10 * 60_000;
        try {
            plus.is_archived = true;
            clock.mockReturnValue(new Date().getTime() + catalogueClock);
            polar.calls = [];
            for (let index = 0; index < 3; index++) await billing.reconcileGroup(groupId);
            // No move back to a plan not on sale, and no loop asking for one.
            expect(updates()).toEqual([]);
            expect(subscription.pending_update ?? null).toBeNull();
            expect((await live(groupId))?.intendedProductId).toBeNull();
            expect(await pool(groupId)).toBe(PLUS_POOL);
            expect(await billingRepository.listGivenUpReissues()).toEqual([
                expect.objectContaining({ groupId, reason: 'revert-unavailable' }),
            ]);
            // Paid after all: no longer stuck.
            polar.orders.find((order) => order.product_id === MAX_FAMILY)!.status = 'paid';
            await billing.reconcileGroup(groupId);
            expect(await billingRepository.listGivenUpReissues()).toEqual([]);
            expect(await pool(groupId)).toBe(MAX_POOL);
        } finally {
            plus.is_archived = false;
            clock.mockReturnValue(new Date().getTime() + catalogueClock + 5 * 60_000);
            await billing.listCatalogue();
            clock.mockRestore();
        }
    });

    test('a 100%-off checkout, which charged nothing, pays for its tier', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({ organizerId: organizer.userId, pooled: true });
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        familySubscription(groupId, { product_id: PRO_FAMILY, units: 4, amount: 0 });
        // As the sandbox showed: paid, net 0, nothing refunded.
        polar.checkoutOrders[0]!.net_amount = 0;
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        expect((await live(groupId))?.paidProductId).toBe(PRO_FAMILY);
    });

    test('a raise Polar billed on another product is not credited, nor its order', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 4,
            members: 3,
        });
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        // Someone moves the plan to Family Max in Polar's dashboard while the raise is on its way;
        // Polar bills the raise on Family Max and its order is paid, with no places on it.
        polar.beforeRaise = async () => {
            subscription.product_id = MAX_FAMILY;
        };
        const result = await billing.ensureGroupSeat(groupId, payer.id);
        expect(result).toEqual({ status: 'changed' });
        // Polar charged: the payer is told so, never asked to try again.
        const told = billing.seatError(result as { status: 'changed' }).message;
        expect(told).toBe(
            'The charge went through but the plan changed at the same time. Refresh to see your places.',
        );
        expect(told).not.toMatch(/try again/i);
        const onMax = polar.orders.filter(
            (order) =>
                order.product_id === MAX_FAMILY && order.billing_reason === 'subscription_update',
        );
        expect(onMax).toHaveLength(1);
        // Nobody is let in on it, and the paid raise on Family Max never pays for Family Max:
        // the family keeps Family Pro's tier and pool (the places themselves were paid for).
        expect(await live(groupId)).toMatchObject({
            productId: MAX_FAMILY,
            paidProductId: PRO_FAMILY,
            uncreditedOrderIds: [onMax[0]!.id],
        });
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(FAMILY_POOL);
    });

    test('the upgrade guard reads the tier paid for from Polar, not the row', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS });
        await billing.changeGroupPlan(payer, groupId, PRO_FAMILY);
        expect((await live(groupId))?.paidProductId).toBe(PRO_FAMILY);
        // Family Pro refunded at Polar; no delivery has arrived. The row still says it's paid.
        const order = polar.orders.find((candidate) => candidate.product_id === PRO_FAMILY)!;
        order.status = 'refunded';
        order.refunded_amount = 1000;
        polar.calls = [];
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(/hasn’t confirmed/),
        });
        expect(updates()).toEqual([]);
        expect(subscription.product_id).toBe(PRO_FAMILY);
    });

    test('a claim left by a change that never finished lapses; one still running holds', async () => {
        const { payer, groupId } = await familyOnPlan({
            product: PRO_FAMILY,
            units: 4,
            members: 3,
        });
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        const set = (interval: string) =>
            rawSql(
                `update group_billing_subscriptions set change_claim_until = now() + interval '${interval}' where group_id = '${groupId}'`,
            );
        await set('1 minute');
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'busy' });
        await set('-1 minute');
        expect(await billing.ensureGroupSeat(groupId, payer.id)).toEqual({ status: 'ok' });
    });

    test('a raise that lands between the first read and the claim is seen by the upgrade’s guard', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PLUS, units: 4 });
        // Right after the upgrade's first read, a place purchase finishes at Polar, its charge
        // still waiting for the bank.
        polar.afterGet = () => {
            subscription.units = 5;
            polar.orders.push({
                id: 'order_raise_waiting',
                subscription_id: subscription.id,
                status: 'pending',
                due_amount: 150,
                created_at: new Date().toISOString(),
                product_id: PLUS,
                billing_reason: 'subscription_update',
                units: 5,
            });
        };
        polar.calls = [];
        await expect(billing.changeGroupPlan(payer, groupId, MAX_FAMILY)).rejects.toMatchObject({
            status: 409,
            message: expect.stringMatching(/hasn’t confirmed/),
        });
        expect(updates()).toEqual([]);
        expect(subscription.product_id).toBe(PLUS);
    });

    test('a change that outlived its claim releases only its own, never a newer one', async () => {
        const { payer, groupId } = await familyOnPlan({ product: PLUS });
        const sub = (await live(groupId))!.id;
        let newer: Date | null = null;
        // Polar is slow: the upgrade's claim runs out and another change takes the family's.
        polar.beforeProductChange = async () => {
            await rawSql(
                `update group_billing_subscriptions set change_claim_until = now() - interval '1 second' where id = '${sub}'`,
            );
            newer = await billingRepository.claimPlanChange(sub, 60_000);
            expect(newer).not.toBeNull();
        };
        await billing.changeGroupPlan(payer, groupId, MAX_FAMILY);
        expect((await live(groupId))?.changeClaimUntil).toEqual(newer);
        // While it is held, nothing else gets in, whatever this server's clock says.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + 10 * 60_000);
        try {
            expect(await billingRepository.claimPlanChange(sub, 60_000)).toBeNull();
        } finally {
            clock.mockRestore();
        }
        await billingRepository.releasePlanChange(sub, newer!);
        expect((await live(groupId))?.changeClaimUntil).toBeNull();
    });

    test('an upgrade that lands between a place purchase’s first read and its claim stops the raise', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({
            product: PLUS,
            units: 4,
            members: 3,
        });
        await setTestMember({
            groupId,
            userId: (await createTestAccount()).userId,
            state: 'accepted',
        });
        // Right after the place purchase's first read, an upgrade to Family Max finishes at
        // Polar, its charge still waiting for the bank.
        polar.afterGet = () => {
            subscription.product_id = MAX_FAMILY;
            polar.orders.push({
                id: 'order_upgrade_waiting',
                subscription_id: subscription.id,
                status: 'pending',
                due_amount: 2000,
                created_at: new Date().toISOString(),
                product_id: MAX_FAMILY,
                billing_reason: 'subscription_update',
            });
        };
        polar.calls = [];
        // The upgrade the bank holds comes first: said as that, not as a place to confirm.
        expect((await billing.ensureGroupSeat(groupId, payer.id)).status).toBe('upgrade-waiting');
        expect(raises()).toEqual([]);
        expect(subscription.units).toBe(4);
    });
});

/* ------------------------------------------------------------------------- */
/* A pooled member's personal plan (docs/families-shared-pool.md 5.1)         */
/* ------------------------------------------------------------------------- */

const HOUR = 60 * 60 * 1000;
type FakeOrder = (typeof polar.orders)[number];

/*
 * A member of a family on a live plan who also pays for Pro: the subscription at
 * Polar, its orders, and HushOS's mirror of it, then let in (what an admission
 * does once it commits: queuePlanEnding). By default the period is 30 days, half
 * used at `now` (whole seconds), with one renewal order of 999 before tax and
 * 180 of tax on top. Polar's clock puts the revoke at `now`.
 */
async function pooledSubscriber(
    options: {
        periodStart?: number;
        periodEnd?: number;
        orders?: (now: number) => Partial<FakeOrder>[];
    } = {},
) {
    const { payer, groupId } = await familyOnPlan();
    const member = await createTestAccount();
    const now = Math.floor(Date.now() / 1000) * 1000;
    const subscription = subscribe(member.userId, {
        id: 'sub_personal',
        current_period_start: new Date(now + (options.periodStart ?? -15 * DAY)).toISOString(),
        current_period_end: new Date(now + (options.periodEnd ?? 15 * DAY)).toISOString(),
        amount: 999,
    });
    const orders = options.orders?.(now) ?? [
        {
            id: 'order_cycle',
            created_at: subscription.current_period_start!,
            billing_reason: 'subscription_cycle',
            net_amount: 999,
            tax_amount: 180,
        },
    ];
    for (const order of orders)
        polar.orders.push({
            id: 'order_x',
            subscription_id: subscription.id,
            status: 'paid',
            due_amount: 0,
            created_at: new Date(now).toISOString(),
            product_id: PRO,
            currency: 'usd',
            ...order,
        });
    await billing.reconcileCustomer(member.userId);
    // Nothing is queued while they are not in the family.
    expect(endingJobs).toEqual([]);
    await setTestMember({ groupId, userId: member.userId, state: 'active' });
    expect(await billing.queuePlanEnding(member.userId)).toBe(true);
    polar.revokeAt = new Date(now).toISOString();
    polar.calls = [];
    return { member, groupId, payer, subscription, now, job: endingJobs[0]! };
}

const refundsMade = () => polar.refunds.map((refund) => [refund.order_id, refund.amount]);
const callsTo = (prefix: string) => polar.calls.filter((call) => call.startsWith(prefix));

/* Runs every job queued since `from`, as the worker would, one after another. */
async function runQueued(from: number) {
    for (const job of endingJobs.slice(from)) await billing.endPersonalPlans(job);
}

describe('a personal plan ends when its owner’s files join a family', () => {
    test('revoked at once and the unused half refunded before tax, exactly once across a retry, a webhook replay and a reconcile', async () => {
        const { member, groupId, job } = await pooledSubscriber();
        expect(job).toMatchObject({ userId: member.userId, groupId });
        // While pooled the plan adds nothing; it still counts in the mirror until it ends.
        expect(await billingRepository.listUnendedSubscriptionIds(member.userId)).toEqual([
            'sub_personal',
        ]);
        await billing.endPersonalPlans(job);
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_personal']);
        // Half of 999 before tax, rounded down: not 589 with its tax, not 500.
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        // Keyed by the membership and the order, at Polar.
        const membership = await billingRepository.getPooledFamily(member.userId);
        expect(polar.refunds[0]?.metadata).toEqual({
            hushos_refund: `${member.userId}:${groupId}:${membership?.admittedAt.toISOString()}:order_cycle`,
        });
        expect(job.admittedAt).toBe(membership?.admittedAt.toISOString());
        // The plan has ended here too: the mirror holds nothing live.
        expect(await billingRepository.listUnendedSubscriptionIds(member.userId)).toEqual([]);

        // pg-boss runs the same job again: the worker died after Polar refunded, before the
        // refund and the ending were marked done here, and (a restore from an older backup)
        // without even the record that HushOS had asked. Only the key ties Polar's refund to it.
        await rawSql(
            "update personal_plan_refunds set status = 'requested', provider_refund_id = null, first_attempted_at = null, last_attempted_at = null",
        );
        await rawSql('update personal_plan_endings set outcome = null');
        await billing.endPersonalPlans(job);
        // Polar delivers the renewal's order.paid again, twice, the second a replay.
        const mark = endingJobs.length;
        const delivery = await signedWebhook({
            type: 'order.paid',
            data: { id: 'order_cycle', customer: { external_id: member.userId } },
        });
        const replay = delivery.clone();
        expect((await billing.handleWebhook(delivery)).status).toBe(200);
        expect((await billing.handleWebhook(replay)).status).toBe(200);
        expect(
            (
                await billing.handleWebhook(
                    await signedWebhook({
                        type: 'order.paid',
                        data: { id: 'order_cycle', customer: { external_id: member.userId } },
                    }),
                )
            ).status,
        ).toBe(200);
        await runQueued(mark);
        // And the daily reconcile.
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        await runQueued(daily);
        expect(callsTo('refunds.create')).toHaveLength(1);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        expect(callsTo('subscriptions.revoke')).toHaveLength(1);
    });

    test('a refund whose answer was lost is found by its key, not made twice', async () => {
        const { job } = await pooledSubscriber();
        polar.refundAnswerLost = true;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        // Polar made it; the retry lists the order's refunds first and finds it.
        await billing.endPersonalPlans(job);
        expect(callsTo('refunds.create')).toHaveLength(1);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('a failed refund is retried from the stored revoke time, listed as owed after five failures in a row, then tried daily', async () => {
        const { member, job, now } = await pooledSubscriber();
        // Revoked, then the orders can't be read: nothing computed yet.
        polar.ordersFail = true;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        expect(callsTo('subscriptions.revoke')).toHaveLength(1);
        polar.ordersFail = false;
        // Refused outright five times (an outage would hold the next ask back; see below).
        polar.refundRefusals = 5;
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            // Every retry an hour after the last: an hour less would be 498 by the first.
            for (let attempt = 1; attempt <= 4; attempt++) {
                vi.setSystemTime(now + attempt * HOUR);
                await expect(billing.endPersonalPlans(job)).rejects.toThrow();
                expect(await billingRepository.listRefundsOwed()).toEqual([]);
            }
            // The fifth in a row: owed, listed, and no longer retried by pg-boss.
            vi.setSystemTime(now + 5 * HOUR);
            expect(await billing.endPersonalPlans(job)).toMatchObject({ owed: 1 });
            expect(await billingRepository.listRefundsOwed()).toEqual([
                expect.objectContaining({
                    orderId: 'order_cycle',
                    userId: member.userId,
                    amount: 499,
                    currency: 'usd',
                    failures: 5,
                }),
            ]);
            // A delivery an hour later doesn't ask Polar again: an owed refund waits a day.
            vi.setSystemTime(now + 6 * HOUR);
            await billing.endPersonalPlans(job);
            expect(callsTo('refunds.create')).toHaveLength(5);
            vi.setSystemTime(now + 29 * HOUR);
            await billing.endPersonalPlans(job);
        } finally {
            vi.useRealTimers();
        }
        expect(callsTo('subscriptions.revoke')).toHaveLength(1);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        // Landed: off the operators' list.
        expect(await billingRepository.listRefundsOwed()).toEqual([]);
    });

    test('a pending refund counts as made, and is made again when it later fails', async () => {
        const { member, job } = await pooledSubscriber();
        polar.refundStatus = 'pending';
        await billing.endPersonalPlans(job);
        // Waiting at Polar: not made again by a retry.
        await billing.endPersonalPlans(job);
        expect(callsTo('refunds.create')).toHaveLength(1);
        // Polar's refund then fails (the card can't take it back).
        polar.refunds[0]!.status = 'failed';
        polar.refundStatus = 'succeeded';
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(daily).map((queued) => queued.userId)).toEqual([member.userId]);
        await runQueued(daily);
        expect(polar.refunds.map((refund) => [refund.amount, refund.status])).toEqual([
            [499, 'failed'],
            [499, 'succeeded'],
        ]);
        // Settled: the next daily reconcile has nothing to queue.
        const next = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(next)).toEqual([]);
    });

    test('tax is never part of the refund: the order’s net amount less what it refunded already', async () => {
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    // 1250 less a 250 discount, 200 of tax on top, 200 refunded as goodwill.
                    net_amount: 1000,
                    tax_amount: 200,
                    refunded_amount: 200,
                },
            ],
        });
        polar.refunds.push({
            id: 'refund_goodwill',
            order_id: 'order_cycle',
            amount: 200,
            status: 'succeeded',
            metadata: {},
            created_at: new Date(Date.now() - DAY).toISOString(),
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([
            ['order_cycle', 200],
            ['order_cycle', 400],
        ]);
    });

    test('an operator’s pending refund on the order is allowed for, not stacked on', async () => {
        const { job } = await pooledSubscriber();
        // Made by hand a day ago, still pending: not yet in the order's refunded total.
        polar.refunds.push({
            id: 'refund_by_hand',
            order_id: 'order_cycle',
            amount: 199,
            status: 'pending',
            metadata: {},
            created_at: new Date(Date.now() - DAY).toISOString(),
        });
        await billing.endPersonalPlans(job);
        // Half of 999 less 199: 400, not 499 on top of the 199.
        expect(refundsMade()).toEqual([
            ['order_cycle', 199],
            ['order_cycle', 400],
        ]);
    });

    test('an operator’s pending refund that later fails is owed again, though HushOS already asked for its own', async () => {
        const { member, job } = await pooledSubscriber();
        polar.refunds.push({
            id: 'refund_by_hand',
            order_id: 'order_cycle',
            amount: 199,
            status: 'pending',
            metadata: {},
            created_at: new Date(Date.now() - DAY).toISOString(),
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([
            ['order_cycle', 199],
            ['order_cycle', 400],
        ]);
        // Something is still pending on the order: it is read again, not settled.
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(daily).map((queued) => queued.userId)).toEqual([member.userId]);
        // The operator's refund fails; the next run owes the 99 it no longer covers.
        polar.refunds[0]!.status = 'failed';
        await runQueued(daily);
        expect(
            polar.refunds
                .filter((refund) => refund.status === 'succeeded')
                .map((refund) => refund.amount),
        ).toEqual([400, 99]);
        const next = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(next)).toEqual([]);
    });

    test('an order paid partly from the customer’s balance refunds its unused share, within what Polar takes', async () => {
        // 300 of the 999 came from credit (from an earlier period): the unused half, 499, is
        // within the 699 Polar will refund on it.
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                    applied_balance_amount: -300,
                },
            ],
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        expect(await billingRepository.listRefundsOwed()).toEqual([]);
    });

    test('a credit of most of the order leaves a refund Polar will take, not one refused for ever', async () => {
        // 800 of credit: Polar takes at most 199 back on it, so 199, never 499 refused for ever.
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                    applied_balance_amount: -800,
                },
            ],
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 199]]);
        expect(await billingRepository.listRefundsOwed()).toEqual([]);
        // The 300 Polar won't take is in front of operators, not lost quietly.
        expect(await billingRepository.listUnrefundable()).toEqual([
            expect.objectContaining({
                subscriptionId: 'sub_personal',
                amount: 300,
                currency: 'usd',
            }),
        ]);
    });

    test('what the balance paid is refunded on the earlier card order the balance came from', async () => {
        // 800 of the 999 came from credit an earlier card order left; Polar takes 199 back on
        // this order, and the other 300 of the unused half on that earlier one.
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                    applied_balance_amount: -800,
                },
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
                // Newer, but in another currency: never where this balance came from.
                {
                    id: 'order_in_euros',
                    created_at: new Date(now - 20 * DAY).toISOString(),
                    billing_reason: 'subscription_update',
                    net_amount: 900,
                    currency: 'eur',
                },
            ],
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([
            ['order_cycle', 199],
            ['order_earlier', 300],
        ]);
        expect(polar.refunds[1]?.metadata.hushos_refund).toMatch(/:order_earlier$/);
        // It lands against an older payment, so it says what it returns.
        expect(polar.refunds[1]?.comment).toMatch(/balance credit/);
        expect(polar.refunds[0]?.comment).not.toMatch(/balance credit/);
        expect(await billingRepository.listUnrefundable()).toEqual([]);
    });

    test('each earlier order takes at most what Polar will refund on it; the rest goes to the next', async () => {
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                    applied_balance_amount: -800,
                },
                // A small top-up: Polar takes back at most 200 on it.
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 200,
                },
                {
                    id: 'order_older',
                    created_at: new Date(now - 75 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([
            ['order_cycle', 199],
            ['order_earlier', 200],
            ['order_older', 100],
        ]);
    });

    test('an earlier order too old to refund is given up after five unanswered asks, listed as owed, never moved', async () => {
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                    applied_balance_amount: -800,
                },
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
                {
                    id: 'order_older',
                    created_at: new Date(now - 75 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        // Older than Stripe will refund: each ask comes back from Polar as a 500, which may yet
        // have made the refund, so it is asked again only once the wait is over.
        polar.refundWindowDays = 30;
        for (let attempt = 1; attempt <= 5; attempt++) {
            const run = billing.endPersonalPlans(job);
            if (attempt < 5) await expect(run).rejects.toThrow();
            else await expect(run).resolves.toMatchObject({ owed: 1 });
            // The wait after an unanswered ask, over.
            await rawSql('update personal_plan_refunds set unsure_until = null');
        }
        // Given up: listed as owed with what it carries, and nothing moves to the older order;
        // not even the daily retry a day later asks again.
        await billing.endPersonalPlans(job);
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            vi.setSystemTime(Date.now() + 25 * HOUR);
            await billing.endPersonalPlans(job);
        } finally {
            vi.useRealTimers();
        }
        expect(callsTo('refunds.create:order_earlier')).toHaveLength(5);
        expect(callsTo('refunds.create:order_older')).toEqual([]);
        expect(refundsMade()).toEqual([['order_cycle', 199]]);
        expect(await billingRepository.listRefundsOwed()).toEqual([
            expect.objectContaining({ orderId: 'order_earlier', amount: 300, failures: 5 }),
        ]);
    });

    test('a disputed renewal’s share is dropped and listed, never moved to an earlier order', async () => {
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                },
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        // A lost dispute returns all 999 by chargeback; 499 on top would be 1,498.
        polar.refusedOrders.set('order_cycle', 'RefundDisputedPayment');
        await billing.endPersonalPlans(job);
        await billing.endPersonalPlans(job);
        expect(callsTo('refunds.create:order_earlier')).toEqual([]);
        expect(callsTo('refunds.create:order_cycle')).toHaveLength(1);
        expect(polar.refunds).toEqual([]);
        expect(await billingRepository.listUnrefundable()).toEqual([
            expect.objectContaining({ subscriptionId: 'sub_personal', amount: 499 }),
        ]);
    });

    test('a disputed earlier order keeps its share out of every other order', async () => {
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                    applied_balance_amount: -800,
                },
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
                {
                    id: 'order_older',
                    created_at: new Date(now - 75 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        polar.refusedOrders.set('order_earlier', 'RefundDisputedPayment');
        await billing.endPersonalPlans(job);
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 199]]);
        expect(callsTo('refunds.create:order_older')).toEqual([]);
        expect(await billingRepository.listUnrefundable()).toEqual([
            expect.objectContaining({ amount: 300 }),
        ]);
    });

    test('a refusal that can be lifted (refunds blocked) is a failure, retried, never moved', async () => {
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                },
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        polar.refusedOrders.set('order_cycle', 'RefundsBlocked');
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        expect(callsTo('refunds.create:order_earlier')).toEqual([]);
        // The block is lifted (the organisation reviewed, the order's flag cleared).
        polar.refusedOrders.clear();
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        expect(await billingRepository.listUnrefundable()).toEqual([]);
    });

    test('refunds already made count first: a refill of the period never adds to what earlier orders hold', async () => {
        // A 1000 card renewal with an operator's 900 refund pending, a 600 upgrade paid from
        // balance, an earlier 1000 card order. Half the period unused.
        const { job, member } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
                {
                    id: 'order_upgrade',
                    created_at: new Date(now - 15 * DAY + HOUR).toISOString(),
                    billing_reason: 'subscription_update',
                    net_amount: 600,
                    applied_balance_amount: -600,
                },
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        polar.refunds.push({
            id: 'refund_by_hand',
            order_id: 'order_cycle',
            amount: 900,
            status: 'pending',
            metadata: {},
            created_at: new Date(Date.now() - DAY).toISOString(),
        });
        // Owed: 50 (half of what the renewal still holds) + 300 (half the upgrade) = 350: 100 on
        // the renewal (all Polar takes), 250 on the earlier order.
        await billing.endPersonalPlans(job);
        const ours = () =>
            polar.refunds
                .filter((refund) => refund.status === 'succeeded' && refund.metadata.hushos_refund)
                .map((refund) => [refund.order_id, refund.amount]);
        expect(ours()).toEqual([
            ['order_cycle', 100],
            ['order_earlier', 250],
        ]);
        // The operator's refund fails: now 500 + 300 = 800 is owed, of which 350 is back already.
        polar.refunds[0]!.status = 'failed';
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(daily).map((queued) => queued.userId)).toEqual([member.userId]);
        await runQueued(daily);
        expect(ours()).toEqual([
            ['order_cycle', 100],
            ['order_earlier', 250],
            ['order_cycle', 450],
        ]);
        const total = ours().reduce((sum, [, amount]) => sum + Number(amount), 0);
        expect(total).toBe(800);
    });

    test('a refund on the earlier order is made once across a lost write, retries and a reconcile', async () => {
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 999,
                    applied_balance_amount: -800,
                },
                {
                    id: 'order_earlier',
                    created_at: new Date(now - 45 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        await billing.endPersonalPlans(job);
        // The worker died after Polar refunded, before anything was written here.
        await rawSql(
            "update personal_plan_refunds set status = 'requested', provider_refund_id = null, first_attempted_at = null, last_attempted_at = null",
        );
        await rawSql('update personal_plan_endings set outcome = null');
        await billing.endPersonalPlans(job);
        await billing.endPersonalPlans(job);
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        await runQueued(daily);
        expect(callsTo('refunds.create')).toHaveLength(2);
        expect(refundsMade()).toEqual([
            ['order_cycle', 199],
            ['order_earlier', 300],
        ]);
    });

    test('a mid-period downgrade’s credit is netted against the refund', async () => {
        // 30 days, 15 used: the renewal paid 1000; a downgrade 10 days in credited 400 for the
        // 20 days left, 300 of it for the 15 still unused. 500 less 300.
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
                {
                    id: 'order_downgrade',
                    created_at: new Date(now - 5 * DAY).toISOString(),
                    billing_reason: 'subscription_update',
                    net_amount: -400,
                },
            ],
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 200]]);
        expect(callsTo('refunds.list:order_downgrade')).toEqual([]);
    });

    test('a downgrade then an upgrade paid from its credit: every unused share counts, signed', async () => {
        // 30 days, revoked on day 15. Day 0 renewal 1000; day 10 a downgrade credits 400 to the
        // balance (300 of it for days 10-30 still unused at day 15); day 12 an upgrade charges
        // 360 for days 12-30, all of it from that balance (300 for the 15 days unused). Owed:
        // 500 - 300 + 300 = 500, all on the renewal, the only order Polar refunds by card. The
        // 40 left in the balance is what the days used were worth.
        const { job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
                {
                    id: 'order_downgrade',
                    created_at: new Date(now - 5 * DAY).toISOString(),
                    billing_reason: 'subscription_update',
                    net_amount: -400,
                },
                {
                    id: 'order_upgrade',
                    created_at: new Date(now - 3 * DAY).toISOString(),
                    billing_reason: 'subscription_update',
                    net_amount: 360,
                    applied_balance_amount: -360,
                },
            ],
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 500]]);
        // Polar would refund nothing on the upgrade: its refunds are never even listed.
        expect(callsTo('refunds.list:order_upgrade')).toEqual([]);
    });

    test('an order that charged nothing is settled without listing its refunds', async () => {
        const { member, job } = await pooledSubscriber({
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 15 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    // A 100%-off code.
                    net_amount: 0,
                },
            ],
        });
        // Even with a token that can't read refunds: there is nothing to ask about.
        polar.refundsUnreadable = true;
        await billing.endPersonalPlans(job);
        expect(callsTo('refunds.')).toEqual([]);
        expect(await billingRepository.listPlanRefunds('sub_personal')).toEqual([
            expect.objectContaining({ orderId: 'order_cycle', amount: 0, status: 'none' }),
        ]);
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(daily).map((queued) => queued.userId)).not.toContain(member.userId);
    });

    test('two runs at once (pg-boss retrying one it took for dead) refund once', async () => {
        const { job } = await pooledSubscriber();
        // The first run takes the ending's lease, revokes, then is held inside its refunds listing
        // until the second run has come and gone: the overlap doesn't depend on timing.
        let release = () => {};
        let held = () => {};
        const holding = new Promise<void>((resolve) => (held = resolve));
        polar.onRefundList = () =>
            new Promise<void>((resolve) => {
                release = resolve;
                held();
            });
        const first = billing.endPersonalPlans(job);
        await holding;
        const second = await Promise.allSettled([billing.endPersonalPlans(job)]);
        release();
        await first;
        // The money: one refund, of the unused half, whatever the runs did.
        expect(callsTo('refunds.create')).toHaveLength(1);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        expect(callsTo('subscriptions.revoke')).toHaveLength(1);
        // The second, run while the first held the lease, stopped before asking Polar for any
        // refund: refused as busy, its listing never made.
        expect(second[0]).toMatchObject({
            status: 'rejected',
            reason: expect.objectContaining({ name: 'PlanEndingBusyError' }),
        });
        expect(callsTo('refunds.list')).toHaveLength(1);
        // The retry pg-boss makes of the one that stopped finds it done.
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('a run that stalled past its lease, which another run took, asks Polar for nothing more', async () => {
        const { job } = await pooledSubscriber();
        // The first run revokes, then stalls in its refunds listing.
        let resume = () => {};
        let stalled = () => {};
        const reached = new Promise<void>((resolve) => (stalled = resolve));
        polar.onRefundList = () =>
            new Promise<void>((resolve) => {
                resume = resolve;
                stalled();
            });
        const first = billing.endPersonalPlans(job);
        await reached;
        // Its lease runs out on the database's clock (pg-boss's ten minutes, say): a retry
        // takes the ending and refunds.
        await rawSql("update personal_plan_endings set lease_until = now() - interval '1 second'");
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        // The first resumes with its stale listing: it must not ask for 499 again.
        resume();
        await expect(first).rejects.toMatchObject({ name: 'PlanEndingBusyError' });
        expect(callsTo('refunds.create')).toHaveLength(1);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('a refund Stripe fails after it was settled is found by the daily reconcile and made again', async () => {
        const { member, job } = await pooledSubscriber();
        await billing.endPersonalPlans(job);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        // Two weeks on, Stripe fails it (the card was closed): Polar marks it failed and takes it
        // back off the order. The ending was settled.
        polar.refunds[0]!.status = 'failed';
        polar.orders.find((order) => order.id === 'order_cycle')!.refunded_amount = 0;
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(daily).map((queued) => queued.userId)).toEqual([member.userId]);
        await runQueued(daily);
        expect(polar.refunds.map((refund) => [refund.amount, refund.status])).toEqual([
            [499, 'failed'],
            [499, 'succeeded'],
        ]);
        // Held again: the next reconcile opens nothing.
        const next = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(next)).toEqual([]);
    });

    test('Polar’s refund.updated for a failed refund of HushOS’s opens its settled ending at once', async () => {
        const { member, job } = await pooledSubscriber();
        await billing.endPersonalPlans(job);
        const refund = polar.refunds[0]!;
        refund.status = 'failed';
        polar.orders.find((order) => order.id === 'order_cycle')!.refunded_amount = 0;
        const mark = endingJobs.length;
        const delivery = await signedWebhook({
            type: 'refund.updated',
            timestamp: new Date().toISOString(),
            data: {
                ...refund,
                modified_at: new Date().toISOString(),
                reason: 'customer_request',
                tax_amount: 90,
                currency: 'usd',
                organization_id: 'org_test',
                subscription_id: 'sub_personal',
                customer_id: 'cus_personal',
                revoke_benefits: false,
                dispute: null,
            },
        });
        expect((await billing.handleWebhook(delivery)).status).toBe(200);
        expect(endingJobs.slice(mark).map((queued) => queued.userId)).toEqual([member.userId]);
        await runQueued(mark);
        expect(polar.refunds.filter((r) => r.status === 'succeeded').map((r) => r.amount)).toEqual([
            499,
        ]);
    });

    test('Polar saying refunded whole while its listing never shows it ends on the owed list', async () => {
        const { job } = await pooledSubscriber();
        polar.refundedAlreadyOrders.add('order_cycle');
        for (let run = 1; run <= 4; run++) {
            await expect(billing.endPersonalPlans(job)).rejects.toThrow();
            expect(await billingRepository.listRefundsOwed()).toEqual([]);
        }
        await expect(billing.endPersonalPlans(job)).resolves.toMatchObject({ owed: 1 });
        expect(await billingRepository.listRefundsOwed()).toEqual([
            expect.objectContaining({ orderId: 'order_cycle', amount: 499, failures: 5 }),
        ]);
    });

    test('a refund that timed out and lands at Polar later is not asked for twice', async () => {
        const { job } = await pooledSubscriber();
        polar.refundLandsLate = true;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        // pg-boss retries a minute later: nothing is listed yet, and nothing is asked.
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        expect(callsTo('refunds.create')).toHaveLength(1);
        // Two minutes after the timeout, Polar commits it; the next run finds it by its key.
        polar.lateRefund?.();
        await billing.endPersonalPlans(job);
        expect(callsTo('refunds.create')).toHaveLength(1);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('a run whose job signal fired stops before asking Polar for anything', async () => {
        const { job } = await pooledSubscriber();
        const expired = new AbortController();
        expired.abort();
        await expect(
            billing.endPersonalPlans(job, { signal: expired.signal }),
        ).rejects.toMatchObject({ name: 'PlanEndingBusyError' });
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(polar.refunds).toEqual([]);
    });

    test('a refund Polar errored on after the card was refunded is not made again', async () => {
        const { job } = await pooledSubscriber();
        // Stripe refunded it; Polar errored and recorded the refund without HushOS's key.
        polar.refundErrorsAfterStripe = true;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        await billing.endPersonalPlans(job);
        expect(callsTo('refunds.create')).toHaveLength(1);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('a mid-period upgrade’s two orders are each prorated over what they paid for', async () => {
        // 30 days, 20 used: the renewal paid for all 30, the upgrade for the last 20.
        const { job } = await pooledSubscriber({
            periodStart: -20 * DAY,
            periodEnd: 10 * DAY,
            orders: (now) => [
                {
                    id: 'order_cycle',
                    created_at: new Date(now - 20 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
                {
                    id: 'order_upgrade',
                    created_at: new Date(now - 10 * DAY).toISOString(),
                    billing_reason: 'subscription_update',
                    net_amount: 600,
                },
                // The period before: paid for days already used. Not refunded.
                {
                    id: 'order_before',
                    created_at: new Date(now - 50 * DAY).toISOString(),
                    billing_reason: 'subscription_cycle',
                    net_amount: 1000,
                },
            ],
        });
        await billing.endPersonalPlans(job);
        expect(refundsMade().sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
            ['order_cycle', 333],
            ['order_upgrade', 300],
        ]);
    });

    test('already revoked at Polar on the first try: prorated from its ended_at, not from now', async () => {
        const { job, now } = await pooledSubscriber();
        // The revoke lands at Polar at `now`, but its answer is lost: no revoke time is stored.
        polar.revokeAnswerLost = true;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
            // The retry an hour later is told 403 AlreadyCanceledSubscription.
            vi.setSystemTime(now + HOUR);
            await billing.endPersonalPlans(job);
        } finally {
            vi.useRealTimers();
        }
        expect(callsTo('subscriptions.revoke')).toHaveLength(2);
        // From its ended_at: half of 999, 499; from the retry's now it would be 498.
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('a plan that had already ended before its owner was pooled refunds nothing', async () => {
        const { member, job, subscription, now } = await pooledSubscriber();
        // It ended three days ago; the delivery that said so never came.
        subscription.status = 'canceled';
        subscription.ended_at = new Date(now - 3 * DAY).toISOString();
        await billing.endPersonalPlans(job);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(callsTo('refunds.')).toEqual([]);
        expect(polar.refunds).toEqual([]);
        // Recorded as ended, here too: nothing is queued again.
        expect(await billingRepository.listUnendedSubscriptionIds(member.userId)).toEqual([]);
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(daily)).toEqual([]);
    });

    test('someone who leaves before their plan is revoked keeps it', async () => {
        const { member, groupId, job, subscription } = await pooledSubscriber();
        // The first try can't reach Polar; they leave before the retry.
        polar.revokeFailures = 1;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        await setTestMember({ groupId, userId: member.userId, state: 'left' });
        await billing.endPersonalPlans(job);
        expect(subscription.ended_at).toBeNull();
        expect(callsTo('subscriptions.revoke')).toHaveLength(1);
        expect(polar.refunds).toEqual([]);
        expect(await billingRepository.listUnendedSubscriptionIds(member.userId)).toEqual([
            'sub_personal',
        ]);
    });

    test('someone whose revoke landed unheard before they left is still refunded', async () => {
        const { member, groupId, job } = await pooledSubscriber();
        // The revoke lands at Polar but its answer is lost; then they leave.
        polar.revokeAnswerLost = true;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        await setTestMember({ groupId, userId: member.userId, state: 'left' });
        await billing.endPersonalPlans(job);
        // Their plan ended while they were pooled: the unused half is theirs all the same.
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('the daily reconcile finds a pooled member whose job was lost, and ends their plan', async () => {
        const { member } = await pooledSubscriber();
        endingJobs.length = 0;
        await billing.reconcilePlanEndings();
        expect(endingJobs.map((queued) => queued.userId)).toEqual([member.userId]);
        await runQueued(0);
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
    });

    test('a personal renewal paid while its owner is pooled is ended and refunded whole', async () => {
        const { member, subscription } = await pooledSubscriber();
        // The job never ran. Polar renews the plan a moment later and says so.
        const renewedAt = Date.now() + 5_000;
        subscription.current_period_start = new Date(renewedAt).toISOString();
        subscription.current_period_end = new Date(renewedAt + 30 * DAY).toISOString();
        polar.orders.push({
            id: 'order_renewal',
            subscription_id: subscription.id,
            status: 'paid',
            due_amount: 0,
            created_at: new Date(renewedAt).toISOString(),
            product_id: PRO,
            billing_reason: 'subscription_cycle',
            net_amount: 999,
            tax_amount: 180,
            currency: 'usd',
        });
        polar.revokeAt = new Date(renewedAt + 60_000).toISOString();
        const mark = endingJobs.length;
        const delivery = await signedWebhook({
            type: 'order.paid',
            data: { id: 'order_renewal', customer: { external_id: member.userId } },
        });
        expect((await billing.handleWebhook(delivery)).status).toBe(200);
        expect(endingJobs.slice(mark).map((queued) => queued.userId)).toContain(member.userId);
        // The queue keeps the first job sent for a person (stately): the admission's.
        await billing.endPersonalPlans(endingJobs[0]!);
        // Paid after they were pooled: all of it back, not the prorated rest.
        expect(refundsMade()).toEqual([['order_renewal', 999]]);
        expect(await billingRepository.listPlanRefunds(subscription.id)).toEqual([
            expect.objectContaining({ orderId: 'order_renewal', amount: 999, status: 'succeeded' }),
        ]);
    });

    test('a family’s first plan going live queues the end of its organizer’s personal plan', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({
            organizerId: organizer.userId,
            pooled: true,
        });
        subscribe(organizer.userId, { id: 'sub_organizer' });
        await billing.reconcileCustomer(organizer.userId);
        // No plan yet: they keep their own.
        expect(endingJobs).toEqual([]);
        await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PRO_FAMILY });
        familySubscription(groupId, { units: 6 });
        await billing.reconcileGroup(groupId);
        expect(endingJobs.map((queued) => [queued.userId, queued.groupId])).toEqual([
            [organizer.userId, groupId],
        ]);
    });
});

/* Its period runs out and a new one starts, its renewal unpaid (an `unpaid` plan's own period). */
function renewUnpaid(subscription: FakeSubscription) {
    const start = Date.parse(subscription.current_period_end);
    subscription.current_period_start = new Date(Math.min(start, Date.now())).toISOString();
    subscription.current_period_end = new Date(Date.now() + 30 * DAY).toISOString();
}

/* An order of `subscription` that Polar holds as paid, made at `createdAt` (now by default). */
function addPaidOrder(
    subscription: FakeSubscription,
    orderId: string,
    createdAt = new Date().toISOString(),
) {
    polar.orders.push({
        id: orderId,
        subscription_id: subscription.id,
        status: 'paid',
        due_amount: 0,
        created_at: createdAt,
        product_id: subscription.product_id,
        currency: 'usd',
        billing_reason: 'subscription_cycle',
        net_amount: 999,
        tax_amount: 180,
    });
}

/* Polar's `order.paid` for an order `addPaidOrder` made. */
async function deliverPaid(
    userId: string,
    subscription: FakeSubscription,
    orderId: string,
    timestamp?: string,
) {
    const order = polar.orders.find((candidate) => candidate.id === orderId)!;
    const delivery = await signedWebhook({
        type: 'order.paid',
        timestamp,
        data: {
            id: orderId,
            subscription_id: subscription.id,
            created_at: order.created_at,
            currency: 'usd',
            net_amount: order.net_amount,
            discount_id: null,
            customer: { external_id: userId },
        },
    });
    const error = vi.spyOn(log, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
        expect((await billing.handleWebhook(delivery)).status).toBe(200);
    } finally {
        error.mockRestore();
        warn.mockRestore();
    }
}

describe('a pooled member’s lapsed personal plan', () => {
    test.each(['unpaid', 'incomplete', 'paused'])(
        'one Polar answers as %s is revoked with nothing refunded; a payment Polar takes afterwards is refunded whole',
        async (status) => {
            const { member, subscription, job } = await pooledSubscriber();
            subscription.status = status;
            // Unpaid or incomplete: a renewal (or first payment) that failed, its period unpaid.
            if (status !== 'paused') renewUnpaid(subscription);
            const mark = endingJobs.length;
            await billing.reconcileCustomer(member.userId);
            // Still the job's: a paused plan would resume on its date and charge.
            expect(endingJobs.length).toBe(mark + 1);
            await billing.endPersonalPlans(job);
            expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_personal']);
            // Nothing of its period was paid for: the paid checkout order of the fixture isn't
            // prorated back as a live plan's would be.
            expect(refundsMade()).toEqual([]);
            expect(await billingRepository.getPlanEnding('sub_personal')).toMatchObject({
                groupId: null,
                outcome: 'settled',
            });
            expect(await billingRepository.listUnendedSubscriptionIds(member.userId)).toEqual([]);
            // A run again (a retry, the daily reconcile) asks Polar nothing more.
            await billing.endPersonalPlans(job);
            expect(callsTo('subscriptions.revoke')).toHaveLength(1);
            // Polar takes a payment for it all the same (a dunning email answered): refunded
            // whole, before tax, that order alone.
            const before = endingJobs.length;
            addPaidOrder(subscription, 'order_late');
            await deliverPaid(member.userId, subscription, 'order_late');
            await runQueued(before);
            expect(refundsMade()).toEqual([['order_late', 999]]);
            expect(await billingRepository.getPlanEnding('sub_personal')).toMatchObject({
                outcome: 'settled',
            });
        },
    );
});

describe('a pooled member’s lapsed plan after leaving and coming back', () => {
    test('a plan whose ending was dropped is revoked once it lapses, and a later payment is refunded', async () => {
        const { member, groupId, job, subscription } = await pooledSubscriber();
        // The first revoke can't reach Polar; they leave before the retry: the ending is dropped.
        polar.revokeFailures = 1;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        await setTestMember({ groupId, userId: member.userId, state: 'left' });
        await billing.endPersonalPlans(job);
        expect((await billingRepository.getPlanEnding('sub_personal'))?.outcome).toBe('dropped');
        // Back in the family; their plan's next renewal fails.
        await setTestMember({ groupId, userId: member.userId, state: 'active' });
        subscription.status = 'unpaid';
        renewUnpaid(subscription);
        const before = endingJobs.length;
        await billing.reconcileCustomer(member.userId);
        await runQueued(before);
        expect(callsTo('subscriptions.revoke')).toEqual([
            'subscriptions.revoke:sub_personal',
            'subscriptions.revoke:sub_personal',
        ]);
        expect(await billingRepository.getPlanEnding('sub_personal')).toMatchObject({
            groupId: null,
            outcome: 'settled',
        });
        expect(refundsMade()).toEqual([]);
        // The daily reconcile has nothing more to queue for them.
        const daily = endingJobs.length;
        await billing.reconcilePlanEndings();
        expect(endingJobs.slice(daily)).toEqual([]);
        // A payment Polar takes for it afterwards is refunded whole.
        addPaidOrder(subscription, 'order_late');
        await deliverPaid(member.userId, subscription, 'order_late');
        await runQueued(daily);
        expect(refundsMade()).toEqual([['order_late', 999]]);
    });
});

describe('a pooled member’s lapsed plan HushOS set out to revoke before', () => {
    test('one whose earlier revoke never landed is revoked by the pooled job', async () => {
        const { userId, subscription } = await (async () => {
            const { userId } = await createTestAccount();
            const subscription = subscribe(userId, { id: 'sub_lapsed' });
            await billing.reconcileCustomer(userId);
            subscription.status = 'unpaid';
            await billing.reconcileCustomer(userId);
            return { userId, subscription };
        })();
        polar.revokeTimesOut = true;
        await expect(
            billing.startCheckout({ id: userId, name: 'Test', email: 'x@hushos.test' }, MAX),
        ).rejects.toMatchObject({ status: 503 });
        expect(subscription.ended_at).toBeNull();
        // They join a family instead.
        const { groupId } = await familyOnPlan();
        await setTestMember({ groupId, userId, state: 'active' });
        endingJobs.length = 0;
        expect(await billing.queuePlanEnding(userId)).toBe(true);
        await runQueued(0);
        expect(subscription.ended_at).toBeTruthy();
        expect((await billingRepository.getPlanEnding('sub_lapsed'))?.revokedAt).toBeInstanceOf(
            Date,
        );
        expect(refundsMade()).toEqual([]);
    });

    test('a revived plan whose lapsed ending was never revoked is ended when its owner joins a family', async () => {
        const { userId, subscription } = await (async () => {
            const { userId } = await createTestAccount();
            const subscription = subscribe(userId, { id: 'sub_lapsed' });
            await billing.reconcileCustomer(userId);
            subscription.status = 'unpaid';
            await billing.reconcileCustomer(userId);
            return { userId, subscription };
        })();
        polar.revokeTimesOut = true;
        await expect(
            billing.startCheckout({ id: userId, name: 'Test', email: 'x@hushos.test' }, MAX),
        ).rejects.toMatchObject({ status: 503 });
        // Paid in the portal; the order.paid delivery is lost.
        subscription.status = 'active';
        addPaidOrder(subscription, 'order_a', subscription.current_period_start);
        await billing.reconcileCustomer(userId);
        const { groupId } = await familyOnPlan();
        await setTestMember({ groupId, userId, state: 'active' });
        endingJobs.length = 0;
        polar.calls = [];
        expect(await billing.queuePlanEnding(userId)).toBe(true);
        await runQueued(0);
        // Ended for the family at once, the unused part of the paid period refunded.
        expect(callsTo('subscriptions.revoke')).toEqual(['subscriptions.revoke:sub_lapsed']);
        expect(await billingRepository.getPlanEnding('sub_lapsed')).toMatchObject({
            groupId,
            outcome: 'settled',
        });
        expect(refundsMade()).toEqual([['order_a', 966]]);
    });

    test('a family ending its owner left before the revoke is taken over by a checkout once the plan lapses', async () => {
        const { member, groupId, job, subscription } = await pooledSubscriber();
        // The family's revoke can't reach Polar; they leave; the plan's payment then fails.
        polar.revokeFailures = 1;
        await expect(billing.endPersonalPlans(job)).rejects.toThrow();
        await setTestMember({ groupId, userId: member.userId, state: 'left' });
        subscription.status = 'unpaid';
        renewUnpaid(subscription);
        await billing.reconcileCustomer(member.userId);
        expect(await billing.startCheckout(userOf(member), MAX)).toEqual({
            url: 'https://polar.test/checkout',
        });
        expect(subscription.ended_at).toBeTruthy();
        expect(await billingRepository.getPlanEnding('sub_personal')).toMatchObject({
            groupId: null,
            outcome: 'settled',
        });
        expect(refundsMade()).toEqual([]);
    });

    test('a lapsed plan Polar has locked doesn’t hold back the end of their live plan', async () => {
        const { member, job } = await pooledSubscriber();
        const other = subscribe(member.userId, { id: 'sub_other' });
        await billing.reconcileCustomer(member.userId);
        other.status = 'unpaid';
        await billing.reconcileCustomer(member.userId);
        polar.revokeRefusals.set('sub_other', { status: 409, error: 'SubscriptionLocked' });
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            await expect(billing.endPersonalPlans(job)).rejects.toThrow(
                'A lapsed personal plan has not been revoked yet.',
            );
        } finally {
            error.mockRestore();
            warn.mockRestore();
        }
        expect(refundsMade()).toEqual([['order_cycle', 499]]);
        expect(callsTo('subscriptions.revoke')).toContain('subscriptions.revoke:sub_personal');
    });
});

describe('a personal plan while pooled', () => {
    test('checkout and resume are refused with in-family; after leaving, the ended plan is gone and checkout works', async () => {
        const { member, groupId, job } = await pooledSubscriber();
        const user = userOf(member);
        const refusal = {
            status: 409,
            code: 'in-family',
            message: 'Your storage comes from The Family. Leave it to choose your own plan.',
        };
        // Before the job ends it (a plan still live) and after.
        await expect(billing.startCheckout(user, MAX)).rejects.toMatchObject(refusal);
        await expect(billing.resume(user)).rejects.toMatchObject(refusal);
        expect(await billing.getSummary(user)).toMatchObject({
            family: { name: 'The Family', planName: 'Family (monthly)' },
        });
        await billing.endPersonalPlans(job);
        await expect(billing.startCheckout(user, PRO)).rejects.toMatchObject(refusal);
        await expect(billing.resume(user)).rejects.toMatchObject(refusal);
        expect(callsTo('checkouts.create')).toEqual([]);
        expect(callsTo('subscriptions.update')).toEqual([]);
        // Leaving: their own allowance again, the free base only (the ended Pro doesn't return).
        await setTestMember({ groupId, userId: member.userId, state: 'left' });
        expect((await authRepository.getStorageAllowance(member.userId))?.quotaBytes).toBe(
            GIB.toString(),
        );
        expect((await billing.getSummary(user)).family).toBeNull();
        expect(await billing.startCheckout(user, PRO)).toMatchObject({
            url: 'https://polar.test/checkout',
        });
    });
});

describe('who stores what in a family', () => {
    test('managers see each member’s own files in whole GiB rounded up; a member sees only their own', async () => {
        const { payer, groupId, areaIds, others } = await familyOnPlan({ members: 1 });
        const plain = await createTestAccount();
        await setTestMember({ groupId, userId: plain.userId, state: 'active' });
        const workspaceOf = async (userId: string) =>
            (await authRepository.getStorageAllowance(userId))!.workspaceId;
        await setTestUsedBytes(await workspaceOf(payer.id), GIB + 1n);
        await setTestUsedBytes(await workspaceOf(others[0]!.userId), 512n * 1024n * 1024n);
        await setTestUsedBytes(await workspaceOf(plain.userId), GIB);
        await setTestUsedBytes(areaIds[0]!, 3n * GIB + 5n);
        const members = [
            { userId: payer.id, ownBytesRounded: (2n * GIB).toString() },
            { userId: plain.userId, ownBytesRounded: GIB.toString() },
            // Under 1 GiB: "0", read as "Under 1 GB".
            { userId: others[0]!.userId, ownBytesRounded: '0' },
        ];
        // The payer (billing) and a `members` holder: everyone, largest first, never exact.
        expect((await billing.getGroupBilling(payer, groupId)).usage).toEqual({
            ownBytes: (GIB + 1n).toString(),
            foldersBytes: (4n * GIB).toString(),
            members,
        });
        expect((await billing.getGroupBilling(userOf(others[0]!), groupId)).usage?.members).toEqual(
            members,
        );
        // A member without either role: their own figure, and nobody else's in any form.
        const glance = await billing.getGroupBilling(userOf(plain), groupId);
        expect(glance.usage).toEqual({
            ownBytes: GIB.toString(),
            foldersBytes: (4n * GIB).toString(),
            members: null,
        });
        const body = JSON.stringify(glance);
        expect(body).not.toContain((GIB + 1n).toString());
        expect(body).not.toContain(String(512n * 1024n * 1024n));
        expect(body).not.toContain(payer.id);
    });
});

describe('a family’s first plan', () => {
    test('is refused when the organizer’s own files are more than its pool', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({
            organizerId: organizer.userId,
            pooled: true,
        });
        await setTestUsedBytes(organizer.workspaceId, 950n * GIB);
        await expect(
            billing.startGroupCheckout(userOf(organizer), groupId, { productId: PLUS }),
        ).rejects.toMatchObject({
            status: 409,
            message:
                'Your files take 950 GB, more than Family Plus’s 800 GB. Choose a bigger plan or free at least 150 GB.',
        });
        expect(callsTo('checkouts.create')).toEqual([]);
        await setTestUsedBytes(organizer.workspaceId, 700n * GIB);
        expect(
            await billing.startGroupCheckout(userOf(organizer), groupId, { productId: PLUS }),
        ).toMatchObject({ url: 'https://polar.test/checkout' });
    });

    test('needs room for files, not for their earlier versions', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({
            organizerId: organizer.userId,
            pooled: true,
        });
        const stores = (files: bigint) =>
            setTestUsedBytes(organizer.workspaceId, 950n * GIB, files);
        const buy = () =>
            billing.startGroupCheckout(userOf(organizer), groupId, { productId: PLUS });
        versions.kept = true;
        try {
            await stores(PLUS_POOL + 1n);
            await expect(buy()).rejects.toMatchObject({
                status: 409,
                message: expect.stringContaining('Your files take 801 GB'),
            });
            expect(callsTo('checkouts.create')).toEqual([]);
            await stores(PLUS_POOL);
            expect(await buy()).toMatchObject({ url: 'https://polar.test/checkout' });
        } finally {
            versions.kept = false;
        }
    });

    test('past the biggest tier on offer it says only what to free: products not offered aren’t a bigger plan', async () => {
        const organizer = await createTestAccount();
        const { groupId } = await createTestFamily({
            organizerId: organizer.userId,
            pooled: true,
        });
        await setTestUsedBytes(organizer.workspaceId, MAX_POOL + 512n * GIB);
        // The catalogue also has Family Mega (8 TB, a tier key HushOS doesn't offer).
        await expect(
            billing.startGroupCheckout(userOf(organizer), groupId, { productId: MAX_FAMILY }),
        ).rejects.toMatchObject({
            status: 409,
            message: 'Your files take 4.5 TB, more than Family Max’s 4 TB. Free at least 512 GB.',
        });
        // With every bigger tier archived (other tests add some), Plus is the biggest on offer.
        // The untiered family products (2 TB) stay on sale at Polar, but no page offers them
        // beside the tiers, so none is "a bigger plan".
        const archived = polar.products.filter((candidate) => {
            const metadata = (candidate.metadata ?? {}) as Record<string, string | undefined>;
            return (
                !candidate.is_archived &&
                metadata.hushos_tier !== undefined &&
                BigInt(metadata.quota_bytes ?? '0') > PLUS_POOL
            );
        });
        const clock = vi.spyOn(Date, 'now');
        // Past every clock an earlier test read the catalogue at (fake timers reach 29 h ahead),
        // so it is read again.
        catalogueClock = Math.max(catalogueClock + 10 * 60_000, 48 * 60 * 60_000);
        try {
            for (const product of archived) product.is_archived = true;
            clock.mockReturnValue(new Date().getTime() + catalogueClock);
            await setTestUsedBytes(organizer.workspaceId, 950n * GIB);
            await expect(
                billing.startGroupCheckout(userOf(organizer), groupId, { productId: PLUS }),
            ).rejects.toMatchObject({
                status: 409,
                message:
                    'Your files take 950 GB, more than Family Plus’s 800 GB. Free at least 150 GB.',
            });
        } finally {
            for (const product of archived) product.is_archived = false;
            clock.mockReturnValue(new Date().getTime() + catalogueClock + 5 * 60_000);
            await billing.listCatalogue();
            clock.mockRestore();
        }
        expect(callsTo('checkouts.create')).toEqual([]);
    });
});

/*
 * A dissolved family's plan (docs/groups-design.md 3.3): set to end at its period's end
 * by the worker, never revoked or refunded, set again every time its payer resumes it
 * (mailed once a period), left to operators when Polar refuses, and its records purged
 * only once it has ended.
 */
describe('a dissolved family’s plan', () => {
    const setToEnd = () =>
        polar.calls.filter((call) => call.includes('"cancel_at_period_end":true'));
    const endsOn = (iso: string) =>
        new Intl.DateTimeFormat('en-GB', {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC',
        }).format(new Date(iso));
    /* The worker: every queued job, in order; the first failure throws. */
    async function runCancelJobs() {
        const outcomes = [];
        for (const groupId of cancelJobs.splice(0))
            outcomes.push(await billing.cancelDissolvedPlan(groupId));
        return outcomes;
    }
    const row = async (subscriptionId: string) =>
        (await billingRepository.getGroupSubscription(subscriptionId))!;
    const resumedWebhook = (groupId: string) =>
        signedWebhook({
            type: 'customer.state_changed',
            data: { id: 'cus_team', external_id: `group:${groupId}`, type: 'team' },
        });

    /*
     * A family on a plan, dissolved as it can be: its payer set the plan to end (leaving
     * last needs that), then took it back in the portal with no delivery yet, so the mirror
     * still says it ends; the payer, its last member, leaves, and the leave route queues
     * the job. Polar holds a plan that renews.
     */
    async function dissolvedResumed() {
        const family = await familyOnPlan({ units: 6 });
        family.subscription.cancel_at_period_end = true;
        await billing.reconcileGroup(family.groupId);
        family.subscription.cancel_at_period_end = false;
        expect(await groupsRepository.leaveGroup(family.groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await billing.queueDissolvedCancel(family.groupId);
        polar.calls = [];
        return family;
    }

    test('dissolving with a plan that can still charge sets it to end at its period’s end, once, and tells the payer when', async () => {
        const { payer, groupId, subscription } = await dissolvedResumed();
        expect(cancelJobs).toEqual([groupId]);
        expect(await runCancelJobs()).toEqual([{ cancelled: 1, refused: 0, revoked: 0 }]);
        expect(setToEnd()).toEqual([
            `subscriptions.update:${subscription.id}:{"cancel_at_period_end":true}`,
        ]);
        // Ended at the period's end, never now: nothing revoked, nothing refunded.
        expect(subscription).toMatchObject({ cancel_at_period_end: true, status: 'active' });
        expect(polar.calls.filter((call) => /revoke|refunds\./.test(call))).toEqual([]);
        expect(await row(subscription.id)).toMatchObject({
            cancelAtPeriodEnd: true,
            endedAt: null,
            dissolveCancels: 1,
        });
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
        // Queued again (a webhook, the daily reconcile): nothing more is set or sent.
        await billing.queueDissolvedCancel(groupId);
        polar.calls = [];
        expect(await runCancelJobs()).toEqual([{ cancelled: 0, refused: 0, revoked: 0 }]);
        expect(setToEnd()).toEqual([]);
        expect(planEndingMail).toHaveLength(1);
    });

    test('a payer who takes the ending back is set to end again every time, and mailed once a period', async () => {
        const { payer, groupId, subscription } = await dissolvedResumed();
        await runCancelJobs();
        for (let resumed = 2; resumed <= 6; resumed++) {
            subscription.cancel_at_period_end = false;
            expect((await billing.handleWebhook(await resumedWebhook(groupId))).status).toBe(200);
            expect(cancelJobs).toEqual([groupId]);
            expect(await runCancelJobs()).toEqual([{ cancelled: 1, refused: 0, revoked: 0 }]);
            expect(subscription.cancel_at_period_end).toBe(true);
            expect((await row(subscription.id)).dissolveCancels).toBe(resumed);
        }
        // One mail for the period, however often it was resumed in it; nothing for operators.
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
        expect(await billingRepository.listGivenUpReissues()).toEqual([]);
        // Resumed into a new period (it renewed): set to end again, and mailed for that period.
        renew(subscription, subscription.product_id);
        subscription.cancel_at_period_end = false;
        await billing.handleWebhook(await resumedWebhook(groupId));
        expect(await runCancelJobs()).toEqual([{ cancelled: 1, refused: 0, revoked: 0 }]);
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: expect.any(String) },
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
    });

    test('a refusal at Polar is listed for operators and not asked again until the plan changes', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        polar.cancelRefusal = { status: 403, error: 'InactiveSubscription' };
        const error = vi.spyOn(log, 'error');
        try {
            // Not thrown, so pg-boss doesn't retry it for ever.
            expect(await runCancelJobs()).toEqual([{ cancelled: 0, refused: 1, revoked: 0 }]);
            expect(error).toHaveBeenCalledWith(
                expect.objectContaining({
                    message: 'Polar refused to end a dissolved family’s plan: cancel it in Polar',
                }),
            );
        } finally {
            error.mockRestore();
        }
        expect(await billingRepository.listGivenUpReissues()).toEqual([
            expect.objectContaining({
                groupId,
                subscriptionId: subscription.id,
                reason: 'dissolved-refused',
            }),
        ]);
        expect(planEndingMail).toEqual([]);
        // The same plan in the same state: no delivery or reconcile queues it, no run asks Polar.
        polar.calls = [];
        await billing.handleWebhook(await resumedWebhook(groupId));
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([]);
        await billing.queueDissolvedCancel(groupId);
        expect(await runCancelJobs()).toEqual([{ cancelled: 0, refused: 0, revoked: 0 }]);
        expect(setToEnd()).toEqual([]);
        // Its state changes (it renewed, and Polar no longer refuses): asked again, and set.
        polar.cancelRefusal = null;
        renew(subscription, subscription.product_id);
        await billing.handleWebhook(await resumedWebhook(groupId));
        expect(cancelJobs).toEqual([groupId]);
        expect(await runCancelJobs()).toEqual([{ cancelled: 1, refused: 0, revoked: 0 }]);
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(await billingRepository.listGivenUpReissues()).toEqual([]);
    });

    test('an answer that can pass (409 SubscriptionLocked during a renewal, 401, 402, a 403 for a plan still renewing) throws for a retry and is never recorded as a refusal', async () => {
        const { payer, groupId, subscription } = await dissolvedResumed();
        cancelJobs.length = 0;
        for (const refusal of [
            { status: 409, error: 'SubscriptionLocked' },
            { status: 401, error: 'Unauthorized' },
            { status: 402, error: 'PaymentFailed' },
            // Polar says it is already set to end, but a read shows it renewing.
            { status: 403, error: 'AlreadyCanceledSubscription' },
        ]) {
            polar.cancelRefusal = refusal;
            await expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeInstanceOf(
                billing.BillingError,
            );
            expect(await row(subscription.id)).toMatchObject({
                cancelAtPeriodEnd: false,
                dissolveRefusedAt: null,
                dissolveRefusedState: null,
            });
            expect(await billingRepository.listGivenUpReissues()).toEqual([]);
            // Still to be set: the next delivery queues it again, as it would a refused one not.
            await billing.handleWebhook(await resumedWebhook(groupId));
            expect(cancelJobs.splice(0)).toEqual([groupId]);
        }
        // The renewal went through and the lock cleared: the retry sets it to end.
        polar.cancelRefusal = null;
        expect(await billing.cancelDissolvedPlan(groupId)).toEqual({
            cancelled: 1,
            refused: 0,
            revoked: 0,
        });
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
    });

    test('a failure Polar keeps repeating (a revoked token) lists the plan for operators after a day, not before, until it is set to end', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        polar.unauthorized = true;
        const listed = async () =>
            (await billingRepository.listGivenUpReissues()).map((row) => [
                row.subscriptionId,
                row.reason,
            ]);
        // Time passes between runs (pg-boss's backoff, then the daily reconcile's re-queue).
        const later = (hours: number) =>
            rawSql(
                `update group_billing_subscriptions set dissolve_failing_since = dissolve_failing_since - interval '${hours} hours' where id = '${subscription.id}'`,
            );
        const run = () =>
            expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeInstanceOf(
                billing.BillingError,
            );
        await run();
        expect((await row(subscription.id)).dissolveFailingSince).not.toBeNull();
        expect(await listed()).toEqual([]);
        await later(23);
        await run();
        expect(await listed()).toEqual([]);
        // A day after the first failure, though later runs failed too: listed, from the first.
        await later(2);
        await run();
        expect(await listed()).toEqual([[subscription.id, 'dissolved-failing']]);
        const since = (await billingRepository.listGivenUpReissues())[0]!.since!;
        expect(Date.now() - since.getTime()).toBeGreaterThan(25 * 60 * 60 * 1000 - 60_000);
        await later(23);
        await run();
        expect(await listed()).toEqual([[subscription.id, 'dissolved-failing']]);
        // The token is fixed and an operator cancels it in Polar: its delivery clears the row.
        polar.unauthorized = false;
        subscription.cancel_at_period_end = true;
        expect((await billing.handleWebhook(await resumedWebhook(groupId))).status).toBe(200);
        expect(await listed()).toEqual([]);
        expect((await row(subscription.id)).dissolveFailingSince).toBeNull();
        expect(setToEnd()).toEqual([]);
    });

    test('a failing plan close to its renewal is listed at its first failure; one renewing later waits a day', async () => {
        const soon = await dissolvedResumed();
        const later = await dissolvedResumed();
        // The mirror knows when each renews: in 30 hours, and in 10 days.
        soon.subscription.current_period_end = new Date(Date.now() + 30 * HOUR).toISOString();
        later.subscription.current_period_end = new Date(Date.now() + 10 * DAY).toISOString();
        for (const family of [soon, later])
            await billing.handleWebhook(await resumedWebhook(family.groupId));
        const listed = async () =>
            (await billingRepository.listGivenUpReissues()).map((row) => [
                row.subscriptionId,
                row.reason,
            ]);
        // Renewing soon is not failing: nothing is listed before a run fails.
        expect(await listed()).toEqual([]);
        polar.unauthorized = true;
        for (const family of [soon, later])
            await expect(billing.cancelDissolvedPlan(family.groupId)).rejects.toBeInstanceOf(
                billing.BillingError,
            );
        expect(await listed()).toEqual([[soon.subscription.id, 'dissolved-failing']]);
        await rawSql(
            `update group_billing_subscriptions set dissolve_failing_since = dissolve_failing_since - interval '25 hours' where id = '${later.subscription.id}'`,
        );
        expect(new Set((await listed()).map(([id, reason]) => `${id} ${reason}`))).toEqual(
            new Set([
                `${soon.subscription.id} dissolved-failing`,
                `${later.subscription.id} dissolved-failing`,
            ]),
        );
    });

    test('setting a failing plan to end clears the failure itself, before any reconcile', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        polar.cancelFailures = 1;
        await expect(billing.cancelDissolvedPlan(groupId)).rejects.toMatchObject({ status: 503 });
        expect((await row(subscription.id)).dissolveFailingSince).not.toBeNull();
        // What a run records once Polar keeps it, before its closing reconcile reads Polar.
        await billingRepository.recordDissolveCancel(subscription.id);
        expect(await row(subscription.id)).toMatchObject({
            dissolveFailingSince: null,
            dissolveCancels: 1,
        });
    });

    test('a refused plan leaves the operators’ list once it is set to end in Polar', async () => {
        const { payer, groupId, subscription } = await dissolvedResumed();
        polar.cancelRefusal = { status: 403, error: 'InactiveSubscription' };
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            expect(await runCancelJobs()).toEqual([{ cancelled: 0, refused: 1, revoked: 0 }]);
        } finally {
            error.mockRestore();
        }
        expect(await billingRepository.listGivenUpReissues()).toEqual([
            expect.objectContaining({
                subscriptionId: subscription.id,
                reason: 'dissolved-refused',
            }),
        ]);
        // An operator cancels it in Polar's dashboard, and its delivery is reconciled: the row
        // goes, though nothing cleared the refusal.
        subscription.cancel_at_period_end = true;
        expect((await billing.handleWebhook(await resumedWebhook(groupId))).status).toBe(200);
        expect((await row(subscription.id)).dissolveRefusedAt).not.toBeNull();
        expect(await billingRepository.listGivenUpReissues()).toEqual([]);
        // HushOS asked this period, so the payer is told the date.
        expect(await runCancelJobs()).toEqual([{ cancelled: 0, refused: 0, revoked: 0 }]);
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
        // Resumed again, in the state Polar refused: back on the list, and not asked again.
        subscription.cancel_at_period_end = false;
        polar.calls = [];
        await billing.handleWebhook(await resumedWebhook(groupId));
        expect(await billingRepository.listGivenUpReissues()).toEqual([
            expect.objectContaining({
                subscriptionId: subscription.id,
                reason: 'dissolved-refused',
            }),
        ]);
        await runCancelJobs();
        expect(setToEnd()).toEqual([]);
    });

    test('a mail that fails is sent by a later run, which every reconcile queues while it is owed', async () => {
        const { payer, groupId, subscription } = await dissolvedResumed();
        mailer.failures = 1;
        const warn = vi.spyOn(log, 'warn');
        try {
            expect(await runCancelJobs()).toEqual([{ cancelled: 1, refused: 0, revoked: 0 }]);
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({ message: 'Plan ending email not sent' }),
            );
        } finally {
            warn.mockRestore();
        }
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(planEndingMail).toEqual([]);
        // The plan already ends, and still a delivery (or the daily reconcile) queues the job.
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([groupId]);
        polar.calls = [];
        expect(await runCancelJobs()).toEqual([{ cancelled: 0, refused: 0, revoked: 0 }]);
        expect(setToEnd()).toEqual([]);
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
        // Sent: nothing more is queued or mailed.
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([]);
        await billing.queueDissolvedCancel(groupId);
        await runCancelJobs();
        expect(planEndingMail).toHaveLength(1);
    });

    test('a set whose answer was lost is mailed by the retry that finds the plan ending', async () => {
        const { payer, groupId, subscription } = await dissolvedResumed();
        polar.cancelAnswerLost = true;
        await expect(billing.cancelDissolvedPlan(groupId)).rejects.toMatchObject({ status: 503 });
        // Polar kept it; HushOS never heard.
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(planEndingMail).toEqual([]);
        // pg-boss's retry: it reads the plan ending, sets nothing, and tells the payer.
        expect(await billing.cancelDissolvedPlan(groupId)).toEqual({
            cancelled: 0,
            refused: 0,
            revoked: 0,
        });
        expect(setToEnd()).toHaveLength(1);
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
    });

    test('a payer who sets the plan to end themselves in a later period is not mailed for it', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        await runCancelJobs();
        expect(planEndingMail).toHaveLength(1);
        // Resumed with no delivery, renewed, then set to end by the payer: HushOS asked for none of it.
        subscription.cancel_at_period_end = false;
        renew(subscription, subscription.product_id);
        subscription.cancel_at_period_end = true;
        expect((await billing.handleWebhook(await resumedWebhook(groupId))).status).toBe(200);
        expect(cancelJobs).toEqual([]);
        await billing.queueDissolvedCancel(groupId);
        expect(await runCancelJobs()).toEqual([{ cancelled: 0, refused: 0, revoked: 0 }]);
        expect(planEndingMail).toHaveLength(1);
    });

    test('a plan set to end after the job read Polar is not set again', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        // The reconcile's read sees it renewing; the payer sets it to end just after.
        polar.afterGet = () => {
            subscription.cancel_at_period_end = true;
        };
        expect(await billing.cancelDissolvedPlan(groupId)).toEqual({
            cancelled: 0,
            refused: 0,
            revoked: 0,
        });
        expect(setToEnd()).toEqual([]);
        expect((await row(subscription.id)).dissolveCancels).toBe(0);
        expect(planEndingMail).toEqual([]);
    });

    const listedAs = async () =>
        (await billingRepository.listGivenUpReissues()).map((entry) => [
            entry.subscriptionId,
            entry.reason,
        ]);
    const purgeDue = async (groupId: string) => {
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        await groupsRepository.purgeDeletedAreas(30);
    };
    const quietly = async <T>(run: () => Promise<T>) => {
        const error = vi.spyOn(log, 'error').mockImplementation(() => {});
        try {
            return await run();
        } finally {
            error.mockRestore();
        }
    };

    test.each(['paused', 'unpaid', 'incomplete'])(
        'a %s plan of a dissolved family is revoked by the job, its ending first, and the purge goes ahead once it has ended',
        async (status) => {
            const { groupId, subscription } = await dissolvedResumed();
            // Paused in the portal, Polar's retries ran out, or a payment never went through:
            // left alone it resumes, or is paid, for a family that is gone.
            subscription.status = status;
            await billing.reconcileGroup(groupId);
            expect(await row(subscription.id)).toMatchObject({ status, endedAt: null });
            const outcomes = await quietly(runCancelJobs);
            expect(outcomes.reduce((sum, outcome) => sum + outcome.revoked, 0)).toBe(1);
            // Never asked to set it to end (Polar sets only an active plan to end): revoked.
            expect(setToEnd()).toEqual([]);
            expect(callsTo('subscriptions.revoke')).toEqual([
                `subscriptions.revoke:${subscription.id}`,
            ]);
            expect(subscription.ended_at).toBeTruthy();
            // The family's ending, so a payment Polar takes afterwards is refunded whole.
            expect(await billingRepository.getPlanEnding(subscription.id)).toMatchObject({
                userId: groupId,
                groupId: null,
                revokedAt: expect.any(Date),
            });
            expect((await row(subscription.id)).endedAt).not.toBeNull();
            expect(await listedAs()).toEqual([]);
            await purgeDue(groupId);
            expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({
                families: 1,
            });
        },
    );

    test('a dissolved family’s first checkout still waiting on the bank is left for a day, then revoked', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        subscription.status = 'incomplete';
        subscription.created_at = new Date(Date.now() - 60 * 60 * 1000).toISOString();
        await billing.reconcileGroup(groupId);
        const first = await quietly(runCancelJobs);
        expect(first.reduce((sum, outcome) => sum + outcome.revoked, 0)).toBe(0);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
        expect(await listedAs()).toEqual([]);
        // A day on, it has neither been paid nor expired: revoked; the next reconcile queued it.
        subscription.created_at = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
        await billing.reconcileGroup(groupId);
        const later = await quietly(runCancelJobs);
        expect(later.reduce((sum, outcome) => sum + outcome.revoked, 0)).toBe(1);
        expect(subscription.ended_at).toBeTruthy();
    });

    test('a dissolved family’s lapsed plan Polar had already ended counts as nothing revoked', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        // Ended at Polar between the job's read and its revoke: after the reconcile's read and
        // the job's own, before the revoke reads it again.
        polar.afterGet = () => {
            polar.afterGet = () => {
                subscription.status = 'canceled';
                subscription.ended_at = new Date().toISOString();
            };
        };
        const outcomes = await quietly(runCancelJobs);
        expect(outcomes.reduce((sum, outcome) => sum + outcome.revoked, 0)).toBe(0);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
    });

    test('a dissolved family’s lapsed plan Polar won’t revoke is listed for operators, and not asked again until it changes', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        subscription.status = 'unpaid';
        polar.revokeRefusals.set(subscription.id, { status: 422, error: 'HTTPValidationError' });
        await billing.reconcileGroup(groupId);
        const outcomes = await quietly(runCancelJobs);
        expect(outcomes.reduce((sum, outcome) => sum + outcome.refused, 0)).toBe(1);
        expect(subscription.ended_at).toBeNull();
        expect(await row(subscription.id)).toMatchObject({
            dissolveRefusal: 'HTTPValidationError',
        });
        expect(await listedAs()).toEqual([[subscription.id, 'dissolved-inactive']]);
        // The purge waits while it can still charge.
        await purgeDue(groupId);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 0 });
        polar.calls = [];
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([]);
        expect(callsTo('subscriptions.revoke')).toEqual([]);
    });

    test('a plan past due beyond Polar’s first page of 100 is found: every page of the family’s plans is read', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        // A hundred ended plans first, then one past due HushOS has no record of.
        for (let i = 0; i < 100; i++)
            familySubscription(groupId, {
                id: `sub_old_${String(i).padStart(3, '0')}`,
                status: 'canceled',
                ended_at: new Date(Date.now() - DAY).toISOString(),
                product_id: PRO_FAMILY,
            });
        const hidden = familySubscription(groupId, {
            id: 'sub_zz_page_two',
            status: 'past_due',
            product_id: 'prod_archived',
        });
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        expect(await quietly(() => billing.cancelDissolvedPlan(groupId))).toMatchObject({
            cancelled: 1,
        });
        expect(hidden.cancel_at_period_end).toBe(true);
    });

    test('a family whose list of plans can’t be read is owed one: listed for operators, kept from the purge, and listed again daily', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        const hidden = familySubscription(groupId, {
            id: 'sub_hidden_owed',
            status: 'past_due',
            product_id: 'prod_archived',
        });
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        // Polar's list fails on every try the job gets.
        polar.listFailure = 503;
        for (let i = 0; i < 3; i++)
            await quietly(async () => {
                await expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeTruthy();
            });
        expect(await billingRepository.listUnlistedFamilies()).toEqual([
            expect.objectContaining({ groupId, since: expect.any(Date) }),
        ]);
        // Its folders gone and the retention over: still not purged.
        await purgeDue(groupId);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 0 });
        // Polar recovers: the daily run lists it again, records the plan and queues the job.
        polar.listFailure = null;
        cancelJobs.length = 0;
        expect(await quietly(() => billing.relistUnlistedFamilies())).toEqual({ failed: 0 });
        expect(await billingRepository.listUnlistedFamilies()).toEqual([]);
        expect(await billingRepository.getGroupSubscription(hidden.id)).toMatchObject({
            status: 'past_due',
            endedAt: null,
        });
        expect(cancelJobs).toEqual([groupId]);
    });

    test('a paused plan whose product the catalogue can no longer read, revoked at Polar, is recorded as ended: the family can be purged', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        subscription.status = 'paused';
        await billing.reconcileGroup(groupId);
        // Its product moves to one the catalogue can't read, and Polar ends it.
        subscription.product_id = 'prod_archived';
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await quietly(() => billing.reconcileGroup(groupId));
        expect(
            (await billingRepository.getGroupSubscription(subscription.id))?.endedAt,
        ).toBeTruthy();
        expect(await billingRepository.listDissolvedChargeable(groupId)).toEqual([]);
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        await purgeDue(groupId);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
    });

    /* A family's readable plan whose product goes unreadable, then ended at Polar, then reinstated. */
    async function endedThenReinstatedUnread(dissolve: boolean) {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        const pool = await billingRepository.getGroupPool(groupId);
        subscription.product_id = 'prod_archived';
        await quietly(() => billing.reconcileGroup(groupId));
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await quietly(() => billing.reconcileGroup(groupId));
        expect(
            (await billingRepository.getGroupSubscription(subscription.id))?.endedAt,
        ).toBeTruthy();
        if (dissolve)
            expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
                status: 'dissolved',
            });
        // Polar's staff reinstate it while its product still can't be read.
        subscription.status = 'active';
        subscription.ended_at = null;
        cancelJobs.length = 0;
        await quietly(() => billing.reconcileGroup(groupId));
        return { ...family, pool };
    }

    test('a readable plan that went unreadable, ended and was reinstated is the family’s plan again, with its tier and pool', async () => {
        const { groupId, subscription, pool } = await endedThenReinstatedUnread(false);
        expect(await billingRepository.getGroupSubscription(subscription.id)).toMatchObject({
            status: 'active',
            endedAt: null,
            productUnread: false,
            productId: PRO_FAMILY,
        });
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.id).toBe(
            subscription.id,
        );
        expect((await billingRepository.getGroupPool(groupId))?.quotaBytes).toBe(pool!.quotaBytes);
    });

    test('the same plan reinstated after its family was dissolved is set to end by the family’s job', async () => {
        const { groupId, subscription } = await endedThenReinstatedUnread(true);
        expect(cancelJobs).toEqual([groupId]);
        expect(await quietly(() => billing.cancelDissolvedPlan(groupId))).toMatchObject({
            cancelled: 1,
        });
        expect(subscription.cancel_at_period_end).toBe(true);
    });

    test('the daily run keeps a family’s list owed until every plan it lists is recorded, and the purge waits through it', async () => {
        const { reconcileBilling } = await import('../../jobs/src/jobs/reconcile-billing');
        const daily = () =>
            reconcileBilling({ id: 'daily', name: 'billing.reconcile', data: {} } as never);
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        // Paused (Polar's state omits it), never mirrored: only Polar's list finds it.
        const hidden = familySubscription(groupId, {
            id: 'sub_hidden_paused',
            status: 'paused',
            product_id: PRO_FAMILY,
        });
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        // The list reads, but that plan's own read times out: on the dissolved family's job (its
        // retries run out), then on the daily run too.
        const original = fakeClient.subscriptions.get.bind(fakeClient.subscriptions);
        const spy = vi
            .spyOn(fakeClient.subscriptions, 'get')
            .mockImplementation(async (id: string) => {
                if (id === hidden.id) throw new PolarClientError(503, { error: 'Timeout' });
                return original(id);
            });
        try {
            await quietly(async () => {
                await expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeTruthy();
            });
            expect(await billingRepository.listUnlistedFamilies()).toEqual([
                expect.objectContaining({ groupId }),
            ]);
            await quietly(async () => {
                await expect(daily()).rejects.toThrow();
            });
        } finally {
            spy.mockRestore();
        }
        // Still owed, nothing recorded, and the family kept.
        expect(await billingRepository.listUnlistedFamilies()).toEqual([
            expect.objectContaining({ groupId }),
        ]);
        expect(await billingRepository.getGroupSubscription(hidden.id)).toBeNull();
        await purgeDue(groupId);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 0 });
        // The next day Polar answers: recorded, no longer owed, and the family's job queued.
        cancelJobs.length = 0;
        await quietly(() => daily());
        expect(await billingRepository.getGroupSubscription(hidden.id)).toMatchObject({
            status: 'paused',
            endedAt: null,
        });
        expect(await billingRepository.listUnlistedFamilies()).toEqual([]);
        expect(cancelJobs).toContain(groupId);
    });

    test('a plan whose unreadable product Polar changes for another unreadable one stays unread: never the family’s plan', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription, payer } = family;
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        const odd = familySubscription(groupId, { id: 'sub_odd', product_id: 'prod_archived' });
        await quietly(() => billing.reconcileGroup(groupId));
        // Moved to another product the catalogue can't read either.
        odd.product_id = 'prod_archived_too';
        await quietly(() => billing.reconcileGroup(groupId));
        await quietly(() => billing.reconcileGroup(groupId));
        expect(await billingRepository.getGroupSubscription(odd.id)).toMatchObject({
            productId: 'prod_archived_too',
            productUnread: true,
        });
        expect(await billingRepository.getLiveGroupSubscription(groupId)).toBeNull();
        expect(await billingRepository.listGroupsPaidBy(payer.id)).toEqual([]);
        expect((await billingRepository.getGroupPool(groupId))?.expiresAt ?? null).toBeNull();
    });

    test('a plan the mirror never held (an unreadable product, past due) is found by the dissolved family’s job at Polar, and set to end', async () => {
        const family = await familyOnPlan({ product: PRO_FAMILY });
        const { groupId, subscription } = family;
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(groupId);
        // Made in Polar's dashboard on an archived product and past due: its deliveries lost, and
        // Polar's customer state doesn't list it.
        const hidden = familySubscription(groupId, {
            id: 'sub_hidden_pd',
            status: 'past_due',
            product_id: 'prod_archived',
        });
        expect(await groupsRepository.leaveGroup(groupId, family.payer.id)).toEqual({
            status: 'dissolved',
        });
        polar.calls = [];
        expect(await quietly(() => billing.cancelDissolvedPlan(groupId))).toMatchObject({
            cancelled: 1,
        });
        expect(hidden.cancel_at_period_end).toBe(true);
        // Recorded, so the purge waits for it to end.
        expect(await billingRepository.getGroupSubscription(hidden.id)).toMatchObject({
            cancelAtPeriodEnd: true,
            endedAt: null,
        });
    });

    test('a dissolved family’s unpaid plan paid as its revoke reads it is set to end by the retry, never left renewing', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        const original = fakeClient.orders.list.bind(fakeClient.orders);
        const spy = vi
            .spyOn(fakeClient.orders, 'list')
            .mockImplementationOnce(async (query: Parameters<typeof original>[0]) => {
                subscription.status = 'active';
                return original(query);
            });
        try {
            await quietly(async () => {
                await expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeInstanceOf(
                    billing.BillingError,
                );
            });
        } finally {
            spy.mockRestore();
        }
        expect(subscription.ended_at).toBeNull();
        // The retry finds it live and sets it to end at its period's end.
        expect(await quietly(() => billing.cancelDissolvedPlan(groupId))).toMatchObject({
            cancelled: 1,
        });
        expect(subscription.cancel_at_period_end).toBe(true);
    });

    test('one plan Polar won’t take now never keeps the others from being set to end, nor the payer’s mail; it is retried', async () => {
        const { groupId, subscription: locked } = await dissolvedResumed();
        // Plan A, the family's own, went unpaid and is locked at Polar; it comes first by id.
        locked.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        // B, live, comes after it (only ever one live plan, so nothing else ends either).
        const subscription = familySubscription(groupId, {
            id: 'sub_zz_live',
            product_id: PRO_FAMILY,
        });
        await billing.reconcileGroup(groupId);
        polar.revokeRefusals.set(locked.id, { status: 409, error: 'SubscriptionLocked' });
        planEndingMail.length = 0;
        await quietly(async () => {
            await expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeInstanceOf(
                billing.BillingError,
            );
        });
        // B was set to end anyway, and its payer told.
        expect(setToEnd()).toEqual([
            `subscriptions.update:${subscription.id}:{"cancel_at_period_end":true}`,
        ]);
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(planEndingMail).toHaveLength(1);
        // A is retried once Polar takes it.
        polar.revokeRefusals.delete(locked.id);
        expect(await quietly(() => billing.cancelDissolvedPlan(groupId))).toMatchObject({
            revoked: 1,
        });
        expect(locked.ended_at).toBeTruthy();
    });

    test('a dissolved family’s lapsed plan whose revoke Polar can’t take just now (429, locked) is retried, never recorded as refused', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        for (const refusal of [
            { status: 429, error: 'TooManyRequests' },
            { status: 409, error: 'SubscriptionLocked' },
        ]) {
            polar.revokeRefusals.set(subscription.id, refusal);
            await quietly(async () => {
                await expect(billing.cancelDissolvedPlan(groupId)).rejects.toBeInstanceOf(
                    billing.BillingError,
                );
            });
            expect(await row(subscription.id)).toMatchObject({ dissolveRefusedAt: null });
            expect(await listedAs()).toEqual([]);
        }
        // The retry, once Polar takes it: revoked.
        polar.revokeRefusals.delete(subscription.id);
        expect(await quietly(() => billing.cancelDissolvedPlan(groupId))).toMatchObject({
            revoked: 1,
        });
        expect(subscription.ended_at).toBeTruthy();
    });

    test('a plan refused while past due that turns unpaid is asked about again, and revoked', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        subscription.status = 'past_due';
        polar.cancelRefusal = { status: 403, error: 'InactiveSubscription' };
        await billing.reconcileGroup(groupId);
        cancelJobs.splice(0);
        await billing.queueDissolvedCancel(groupId);
        expect(await quietly(runCancelJobs)).toEqual([{ cancelled: 0, refused: 1, revoked: 0 }]);
        expect(setToEnd()).toHaveLength(1);
        expect(await listedAs()).toEqual([[subscription.id, 'dissolved-refused']]);
        // Polar's retries run out: a new state, so the next reconcile queues the job again.
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([groupId]);
        expect(await quietly(runCancelJobs)).toEqual([{ cancelled: 0, refused: 0, revoked: 1 }]);
        // Revoked this time, without asking Polar to set it to end.
        expect(setToEnd()).toHaveLength(1);
        expect(subscription.ended_at).toBeTruthy();
        expect(await listedAs()).toEqual([]);
        await billing.reconcileGroup(groupId);
        expect(cancelJobs).toEqual([]);
    });

    test('an unpaid plan Polar no longer has is recorded as ended, and the purge goes ahead', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        expect(await row(subscription.id)).toMatchObject({ status: 'unpaid', endedAt: null });
        cancelJobs.splice(0);
        // Gone at Polar (404): nothing can charge, so the sweep ends it, its status as last seen.
        polar.subscriptions.delete(subscription.id);
        await billing.reconcileGroup(groupId);
        expect(await row(subscription.id)).toMatchObject({
            status: 'unpaid',
            endedAt: expect.any(Date),
        });
        expect(cancelJobs).toEqual([]);
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        expect(await groupsRepository.purgeDeletedAreas(30)).toBe(1);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
    });

    test('a failure at Polar throws for a retry, and the retry sets it to end once', async () => {
        const { payer, groupId, subscription } = await dissolvedResumed();
        polar.cancelFailures = 1;
        await expect(billing.cancelDissolvedPlan(groupId)).rejects.toMatchObject({ status: 503 });
        expect(subscription.cancel_at_period_end).toBe(false);
        expect((await row(subscription.id)).dissolveCancels).toBe(0);
        expect(planEndingMail).toEqual([]);
        // pg-boss's retry: the claim was let go, and this time Polar keeps it.
        expect(await billing.cancelDissolvedPlan(groupId)).toEqual({
            cancelled: 1,
            refused: 0,
            revoked: 0,
        });
        expect(subscription.cancel_at_period_end).toBe(true);
        expect(setToEnd()).toHaveLength(2);
        expect((await row(subscription.id)).dissolveCancels).toBe(1);
        expect(planEndingMail).toEqual([
            { to: payer.email, endsOn: endsOn(subscription.current_period_end) },
        ]);
    });

    test('two runs at once set it to end once: the second finds the plan claimed', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        let second: Promise<unknown> | undefined;
        // The second run starts while the first is inside Polar's call, before Polar keeps it.
        polar.beforeCancel = async () => {
            second = billing.cancelDissolvedPlan(groupId);
            await second.catch(() => {});
        };
        expect(await billing.cancelDissolvedPlan(groupId)).toEqual({
            cancelled: 1,
            refused: 0,
            revoked: 0,
        });
        await expect(second).rejects.toBeInstanceOf(billing.DissolveCancelBusyError);
        expect(setToEnd()).toHaveLength(1);
        expect((await row(subscription.id)).dissolveCancels).toBe(1);
        expect(planEndingMail).toHaveLength(1);
        // Its retry finds it set.
        expect(await billing.cancelDissolvedPlan(groupId)).toEqual({
            cancelled: 0,
            refused: 0,
            revoked: 0,
        });
        expect(setToEnd()).toHaveLength(1);
    });

    test('dissolving a family without a plan that can still charge asks Polar nothing, or only for its list of plans', async () => {
        // Never bought one.
        const organizer = await createTestAccount();
        const never = await createTestFamily({ organizerId: organizer.userId });
        expect(await groupsRepository.leaveGroup(never.groupId, organizer.userId)).toEqual({
            status: 'dissolved',
        });
        // Had one, which ended.
        const ended = await familyOnPlan({ units: 6 });
        ended.subscription.status = 'canceled';
        ended.subscription.cancel_at_period_end = true;
        ended.subscription.ended_at = new Date().toISOString();
        await billing.reconcileGroup(ended.groupId);
        expect(await groupsRepository.leaveGroup(ended.groupId, ended.payer.id)).toEqual({
            status: 'dissolved',
        });
        polar.calls = [];
        for (const groupId of [never.groupId, ended.groupId])
            await billing.queueDissolvedCancel(groupId);
        expect(await runCancelJobs()).toEqual([
            { cancelled: 0, refused: 0, revoked: 0 },
            { cancelled: 0, refused: 0, revoked: 0 },
        ]);
        // The family that never had a customer: nothing. The other: its plans listed once (one the
        // mirror never held would be found there), and nothing more.
        expect(polar.calls).toEqual([`subscriptions.list:group:${ended.groupId}`]);
        expect(planEndingMail).toEqual([]);
    });

    test('the family’s records are purged only once its plan has actually ended', async () => {
        const { groupId, subscription } = await dissolvedResumed();
        await runCancelJobs();
        // 31 days on: its folders went with the trash's retention.
        await rawSql(
            `update groups set dissolved_at = now() - interval '31 days' where id = '${groupId}'`,
        );
        await rawSql(
            `update workspaces set deleted_at = now() - interval '31 days' where group_id = '${groupId}'`,
        );
        expect(await groupsRepository.purgeDeletedAreas(30)).toBe(1);
        // Set to end, still running: the records stay.
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 0 });
        expect(await groupsRepository.getGroupRow(groupId)).not.toBeNull();
        // The period ends at Polar and its delivery is reconciled: now they go.
        subscription.status = 'canceled';
        subscription.ended_at = new Date().toISOString();
        expect((await billing.handleWebhook(await resumedWebhook(groupId))).status).toBe(200);
        expect(cancelJobs).toEqual([]);
        expect(await groupsRepository.purgeDissolvedFamilies(30)).toMatchObject({ families: 1 });
        expect(await groupsRepository.getGroupRow(groupId)).toBeNull();
        // The billing records are kept, by the family's id.
        expect(await row(subscription.id)).toMatchObject({ groupId, status: 'canceled' });
    });
});

describe('reconciles that overlap', () => {
    /*
     * The next call of `method` is answered by Polar, then held with a copy of that answer, so
     * the reconcile it belongs to keeps an older reading while another runs and commits.
     */
    function holdNextAnswer<T extends object>(target: T, method: keyof T & string) {
        const original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
        let reached!: () => void;
        let release!: () => void;
        const held = new Promise<void>((resolve) => (reached = resolve));
        const released = new Promise<void>((resolve) => (release = resolve));
        const spy = vi.spyOn(target, method as never).mockImplementationOnce((async (
            ...args: unknown[]
        ) => {
            const answer = structuredClone(await original(...args));
            reached();
            await released;
            return answer;
        }) as never);
        return { held, release, restore: () => spy.mockRestore() };
    }
    const pool = async (groupId: string) =>
        (await billingRepository.getGroupPool(groupId))?.quotaBytes ?? null;
    const allowance = async (userId: string) =>
        (await authRepository.getStorageAllowance(userId))?.quotaBytes;
    const quietly = async <T>(run: () => Promise<T>) => {
        const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
        try {
            return await run();
        } finally {
            warn.mockRestore();
        }
    };

    test('a family’s reconcile that read the plan unpaid, committing after one that read it paid, leaves the pool', async () => {
        const { groupId, subscription } = await familyOnPlan();
        subscription.status = 'unpaid';
        await billing.reconcileGroup(groupId);
        expect(await pool(groupId)).toBe(0n);
        // A reads it unpaid; the payment lands; B reads it active and writes the pool.
        const hold = holdNextAnswer(fakeClient.subscriptions, 'get');
        try {
            const older = billing.reconcileGroup(groupId);
            await hold.held;
            subscription.status = 'active';
            await billing.reconcileGroup(groupId);
            expect(await pool(groupId)).toBe(FAMILY_POOL);
            hold.release();
            await older;
        } finally {
            hold.restore();
        }
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        expect(await seatLimit(groupId)).toBe(6);
    });

    test('a family’s reconcile that read the plan active, committing after one that read it unpaid, gives no pool', async () => {
        const { groupId, subscription } = await familyOnPlan();
        expect(await pool(groupId)).toBe(FAMILY_POOL);
        const hold = holdNextAnswer(fakeClient.subscriptions, 'get');
        try {
            const older = billing.reconcileGroup(groupId);
            await hold.held;
            subscription.status = 'unpaid';
            await billing.reconcileGroup(groupId);
            expect(await pool(groupId)).toBe(0n);
            hold.release();
            await older;
        } finally {
            hold.restore();
        }
        expect(await pool(groupId)).toBe(0n);
        expect(await seatLimit(groupId)).toBeNull();
    });

    test('a person’s reconcile that read the plan unpaid, committing after one that read it paid, leaves the allowance', async () => {
        const { userId } = await createTestAccount();
        const sub = subscribe(userId, { id: 'sub_overlap_paid' });
        await billing.reconcileCustomer(userId);
        sub.status = 'unpaid';
        await billing.reconcileCustomer(userId);
        expect(await allowance(userId)).toBe(GIB.toString());
        // A reads it unpaid (its own read: the state omits it); paid; B reads it active.
        const hold = holdNextAnswer(fakeClient.subscriptions, 'get');
        try {
            const older = billing.reconcileCustomer(userId);
            await hold.held;
            sub.status = 'active';
            await billing.reconcileCustomer(userId);
            expect(await allowance(userId)).toBe((501n * GIB).toString());
            hold.release();
            await older;
        } finally {
            hold.restore();
        }
        expect(await allowance(userId)).toBe((501n * GIB).toString());
    });

    test('a person’s reconcile that read the plan active, committing after one that read it ended, gives no allowance', async () => {
        const { userId } = await createTestAccount();
        const sub = subscribe(userId, { id: 'sub_overlap_ended' });
        await billing.reconcileCustomer(userId);
        expect(await allowance(userId)).toBe((501n * GIB).toString());
        // A reads the state with the plan active; it is revoked; B reads it ended.
        const hold = holdNextAnswer(fakeClient.customers, 'getStateExternal');
        try {
            const older = billing.reconcileCustomer(userId);
            await hold.held;
            sub.status = 'canceled';
            sub.ended_at = new Date().toISOString();
            await billing.reconcileCustomer(userId);
            expect(await allowance(userId)).toBe(GIB.toString());
            hold.release();
            await older;
        } finally {
            hold.restore();
        }
        expect(await allowance(userId)).toBe(GIB.toString());
    });

    test('a family’s reconcile that began before a raise was answered reads Polar again, and keeps the raise', async () => {
        const { payer, groupId, subscription } = await familyOnPlan();
        const hold = holdNextAnswer(fakeClient.subscriptions, 'get');
        try {
            const older = billing.reconcileGroup(groupId);
            await hold.held;
            await billing.setGroupUnits(payer, groupId, 9);
            expect(await seatLimit(groupId)).toBe(9);
            polar.calls = [];
            hold.release();
            await older;
        } finally {
            hold.restore();
        }
        expect(subscription.units).toBe(9);
        expect((await billingRepository.getLiveGroupSubscription(groupId))?.units).toBe(9);
        expect(await seatLimit(groupId)).toBe(9);
        // Read again from the start.
        expect(polar.calls).toContain(`customers.getStateExternal:group:${groupId}`);
    });

    test('an upgrade answered before a revocation, its bookkeeping held, writes nothing once a reconcile has read the revocation', async () => {
        const { payer, groupId, subscription } = await familyOnPlan({ product: PRO_FAMILY });
        const waiting = async (count: number) => {
            for (let tries = 0; tries < 500; tries++) {
                const { rows } = await rawSql(
                    "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'",
                );
                if ((rows[0] as { n: number }).n >= count) return;
                await new Promise((resolve) => setTimeout(resolve, 10));
            }
            throw new Error('Nothing waited on the plan’s row');
        };
        // Polar answers the upgrade; the plan's row is then held (a slow write elsewhere), so the
        // upgrade's bookkeeping waits with Polar's answer in hand.
        const holder = await db.$client.connect();
        const original = fakeClient.subscriptions.update.bind(fakeClient.subscriptions);
        const spy = vi.spyOn(fakeClient.subscriptions, 'update').mockImplementationOnce((async (
            ...args: Parameters<typeof original>
        ) => {
            const answer = structuredClone(await original(...args));
            await holder.query('begin');
            await holder.query(
                'select id from group_billing_subscriptions where id = $1 for update',
                [subscription.id],
            );
            return answer;
        }) as typeof original);
        let upgrade: Promise<unknown> | undefined;
        let revoked: Promise<unknown> | undefined;
        try {
            upgrade = billing
                .changeGroupPlan(payer, groupId, MAX_FAMILY)
                .catch((error: unknown) => error);
            await waiting(1);
            // Polar's staff revoke the plan; its delivery reads that and waits for the row too.
            subscription.status = 'canceled';
            subscription.ended_at = new Date().toISOString();
            revoked = billing.reconcileGroup(groupId);
            await waiting(2);
        } finally {
            await holder.query('commit');
            holder.release();
            spy.mockRestore();
        }
        await Promise.all([upgrade, revoked]);
        expect(
            (await billingRepository.getGroupSubscription(subscription.id))?.endedAt,
        ).toBeTruthy();
        expect(await billingRepository.getLiveGroupSubscription(groupId)).toBeNull();
        expect(await pool(groupId)).toBe(0n);
    });

    test('a plan whose product can’t be read, ended at Polar, is not brought back by a reconcile that read it earlier', async () => {
        const { groupId } = await familyOnPlan();
        const unread = familySubscription(groupId, {
            id: 'sub_overlap_unread',
            product_id: 'prod_archived',
        });
        await quietly(() => billing.reconcileGroup(groupId));
        expect(await billingRepository.getGroupSubscription(unread.id)).toMatchObject({
            productUnread: true,
            endedAt: null,
        });
        const original = fakeClient.subscriptions.get.bind(fakeClient.subscriptions);
        let reached!: () => void;
        let release!: () => void;
        const held = new Promise<void>((resolve) => (reached = resolve));
        const released = new Promise<void>((resolve) => (release = resolve));
        let first = true;
        const spy = vi
            .spyOn(fakeClient.subscriptions, 'get')
            .mockImplementation(async (id: string) => {
                const answer = structuredClone(await original(id));
                if (id === unread.id && first) {
                    first = false;
                    reached();
                    await released;
                }
                return answer;
            });
        try {
            const older = quietly(() => billing.reconcileGroup(groupId));
            await held;
            unread.status = 'canceled';
            unread.ended_at = new Date().toISOString();
            await quietly(() => billing.reconcileGroup(groupId));
            expect((await billingRepository.getGroupSubscription(unread.id))?.endedAt).toBeTruthy();
            release();
            await older;
        } finally {
            spy.mockRestore();
        }
        expect((await billingRepository.getGroupSubscription(unread.id))?.endedAt).toBeTruthy();
    });
});
