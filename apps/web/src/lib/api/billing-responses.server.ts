import '@/lib/server-only';
import { t } from 'elysia';

/*
 * What every billing route answers (billing.server.ts), field for field: plans and checkout,
 * families' plans, referrals and affiliates. Elysia checks a reply against its schema and drops
 * every field the schema does not name, so a column added to a row later stays on the server.
 * Each mirrors the type in @hushos/billing/api that the handler returns: a field the schema
 * misses is silently dropped, and one it requires that the handler leaves out fails the request.
 * Amounts are whole minor units (integers), byte counts decimal strings, dates ISO strings.
 * Polar's subscription status and interval stay plain strings: Polar may add one, and the
 * clients read an unknown status as an ended plan, so the server must not refuse it.
 */

const interval = t.Union([t.Literal('month'), t.Literal('year')]);

/* Plan: one fixed price per currency, minor units by lowercase ISO code. */
const plan = t.Object({
    id: t.String(),
    name: t.String(),
    description: t.Nullable(t.String()),
    interval,
    amount: t.Integer(),
    currency: t.String(),
    prices: t.Record(t.String(), t.Integer()),
    quotaBytes: t.String(),
    recommended: t.Boolean(),
});

/* FamilyPlan: a base and a per-member price per currency; tier null for the plan before the tiers. */
const familyPlan = t.Object({
    id: t.String(),
    name: t.String(),
    description: t.Nullable(t.String()),
    interval,
    tier: t.Nullable(t.Union([t.Literal('plus'), t.Literal('pro'), t.Literal('max')])),
    recommended: t.Boolean(),
    prices: t.Record(t.String(), t.Object({ base: t.Integer(), perMember: t.Integer() })),
    includedMembers: t.Integer(),
    maxMembers: t.Integer(),
    quotaBytes: t.String(),
});

/* GET /billing/catalogue (Catalogue): empty lists with billing off. */
export const catalogueResponse = t.Object({
    enabled: t.Boolean(),
    freeQuotaBytes: t.String(),
    plans: t.Array(plan),
    families: t.Array(familyPlan),
});

/*
 * BillingSummary: GET /billing, and what sync, cancel and resume answer. The subscription is the
 * live plan, else a lapsed one, else the last; `endedAt` set once it ended. All null with billing off.
 */
export const summaryResponse = t.Object({
    enabled: t.Boolean(),
    hasCustomer: t.Boolean(),
    subscription: t.Nullable(
        t.Object({
            id: t.String(),
            productId: t.String(),
            productName: t.String(),
            status: t.String(),
            recurringInterval: t.String(),
            amount: t.Nullable(t.Integer()),
            currency: t.Nullable(t.String()),
            quotaBytes: t.String(),
            currentPeriodEnd: t.String(),
            cancelAtPeriodEnd: t.Boolean(),
            endedAt: t.Nullable(t.String()),
        }),
    ),
    intendedPlan: t.Nullable(t.String()),
    intendedFamily: t.Nullable(
        t.Object({
            plan: t.String(),
            currency: t.Nullable(t.String()),
            people: t.Nullable(t.Integer()),
        }),
    ),
    family: t.Nullable(t.Object({ name: t.String(), planName: t.Nullable(t.String()) })),
});

/*
 * POST /billing/checkout: Polar's checkout; or, for a switch in place, null, or the portal with
 * `confirmPayment` when the bank wants the person to confirm the charge.
 */
export const checkoutResponse = t.Object({
    url: t.Nullable(t.String()),
    // Always true when present; typed boolean by startCheckout and BillingApi.
    confirmPayment: t.Optional(t.Boolean()),
});

/* A Polar page to send the person to: a portal, or a family's checkout. */
export const urlResponse = t.Object({ url: t.String() });

/* POST /billing/coupon: the code kept for the next checkout, as the provider or creator spells it. */
export const couponResponse = t.Object({ code: t.String() });

/* POST /billing/intended-family/forget. */
export const forgottenResponse = t.Object({ success: t.Literal(true) });

/* ------------------------------------------------------------------------- */
/* Families */

const standing = t.Union([t.Literal('payment-failed'), t.Literal('paused')]);
const pool = t.Nullable(
    t.Object({
        usedBytes: t.String(),
        filesBytes: t.Optional(t.String()),
        quotaBytes: t.String(),
    }),
);
/* FamilyUsage: absent with billing off; `members` null for anyone who manages no one. */
const usage = t.Optional(
    t.Object({
        ownBytes: t.Nullable(t.String()),
        foldersBytes: t.String(),
        members: t.Nullable(t.Array(t.Object({ userId: t.String(), ownBytesRounded: t.String() }))),
    }),
);

/*
 * GroupBillingSummary, told apart by `view`. The manager's (FamilyBillingDetail) has no
 * `lapsedPlan` or `usage` with billing off; the member's glance (FamilyPlanGlance) has no
 * `lapsedPlan` while a plan is live, and its lapsed plan carries `ids` only for whoever pays.
 */
const groupBilling = t.Union([
    t.Object({
        enabled: t.Boolean(),
        view: t.Literal('manage'),
        plans: t.Array(familyPlan),
        payer: t.Nullable(t.Object({ userId: t.String(), you: t.Boolean() })),
        subscription: t.Nullable(
            t.Object({
                id: t.String(),
                productId: t.String(),
                productName: t.String(),
                status: t.String(),
                recurringInterval: t.String(),
                amount: t.Nullable(t.Integer()),
                currency: t.Nullable(t.String()),
                units: t.Integer(),
                paidUnits: t.Integer(),
                pendingUnits: t.Nullable(t.Integer()),
                pendingProductId: t.Nullable(t.String()),
                paidProductId: t.Nullable(t.String()),
                includedMembers: t.Integer(),
                quotaBytes: t.String(),
                currentPeriodStart: t.String(),
                currentPeriodEnd: t.String(),
                cancelAtPeriodEnd: t.Boolean(),
            }),
        ),
        lastPlan: t.Nullable(t.Object({ productName: t.String(), endedAt: t.String() })),
        lapsedPlan: t.Optional(
            t.Nullable(t.Object({ productName: t.String(), standing, ids: t.Array(t.String()) })),
        ),
        storage: pool,
        usage,
        seats: t.Object({ used: t.Integer(), limit: t.Integer() }),
        nextPlace: t.Nullable(t.Object({ amount: t.Integer(), currency: t.String() })),
    }),
    t.Object({
        enabled: t.Boolean(),
        view: t.Literal('member'),
        hasPlan: t.Boolean(),
        planName: t.Nullable(t.String()),
        // The subscription ids go only to the member who pays (lapsedGlanceOf): a variant each,
        // so a plain member's glance can never carry them, even if a later change put them there.
        lapsedPlan: t.Optional(
            t.Nullable(
                t.Union([
                    t.Object({
                        productName: t.String(),
                        standing,
                        youPay: t.Literal(true),
                        ids: t.Array(t.String()),
                    }),
                    t.Object({ productName: t.String(), standing, youPay: t.Literal(false) }),
                ]),
            ),
        ),
        storage: pool,
        usage,
    }),
]);

/* GET /billing/groups/:id and POST /billing/groups/:id/sync. */
export const groupBillingResponse = groupBilling;

/* POST /billing/groups/:id/cancel and /resume: the family's plan as Polar holds it after. */
export const groupBillingChangedResponse = t.Object({ billing: groupBilling });

/* POST /billing/groups/:id/units: the portal with `confirmPayment` when the bank wants the payer. */
export const groupUnitsResponse = t.Object({
    billing: groupBilling,
    url: t.Nullable(t.String()),
    confirmPayment: t.Optional(t.Literal(true)),
});

/* POST /billing/groups/:id/plan (PlanChange): a bigger tier now, a smaller one at renewal, or kept. */
export const groupPlanResponse = t.Object({
    billing: groupBilling,
    url: t.Nullable(t.String()),
    confirmPayment: t.Optional(t.Literal(true)),
    when: t.Union([t.Literal('now'), t.Literal('renewal'), t.Literal('kept')]),
});

/* ------------------------------------------------------------------------- */
/* Referrals and affiliates */

const duration = t.Union([t.Literal('once'), t.Literal('forever'), t.Literal('repeating')]);

/* Commission earned per currency, minor units: not ready yet, ready to be paid out, and paid out. */
const affiliateStats = t.Object({
    signups: t.Integer(),
    orders: t.Integer(),
    earnings: t.Record(
        t.String(),
        t.Object({
            waiting: t.Integer(),
            nextReadyAt: t.Nullable(t.String()),
            ready: t.Integer(),
            paid: t.Integer(),
        }),
    ),
});

/* AffiliateView: the operator's. */
const affiliate = t.Object({
    id: t.String(),
    name: t.String(),
    slug: t.String(),
    code: t.String(),
    url: t.String(),
    percentOff: t.Integer(),
    duration,
    durationMonths: t.Nullable(t.Integer()),
    commissionBps: t.Integer(),
    live: t.Boolean(),
    active: t.Boolean(),
    parentId: t.Nullable(t.String()),
    level: t.Integer(),
    mayBringIn: t.Boolean(),
    endedAt: t.Nullable(t.String()),
    earningEndedAt: t.Nullable(t.String()),
    used: t.Boolean(),
    accountDeleted: t.Boolean(),
    readyDigest: t.Nullable(t.String()),
    codeSettled: t.Boolean(),
    userId: t.Nullable(t.String()),
    accountEmail: t.Nullable(t.String()),
    pendingEmail: t.Nullable(t.String()),
    notes: t.Nullable(t.String()),
    providerDiscountId: t.Nullable(t.String()),
    createdAt: t.String(),
    stats: affiliateStats,
});

const rewards = t.Object({
    count: t.Integer(),
    bytes: t.String(),
    bonusBytes: t.String(),
    capBytes: t.String(),
});

/* GET /billing/referrals (ReferralSummary): the person's invite. */
export const referralsResponse = t.Object({
    code: t.String(),
    url: t.String(),
    joined: t.Integer(),
    signup: rewards,
    paid: rewards,
    affiliates: t.Array(t.Never()),
});

/* AffiliatePeriods: what came through somebody, and what the reader earned by it, by currency. */
const figures = t.Object({
    brought: t.Integer(),
    orders: t.Integer(),
    earned: t.Record(t.String(), t.Integer()),
});
const periods = t.Object({ week: figures, month: figures, all: figures });
const affiliateState = t.Union([
    t.Literal('working'),
    t.Literal('paused'),
    t.Literal('held'),
    t.Literal('removed'),
]);

/*
 * GET /billing/my-affiliate (AffiliatePage): an affiliate's own places and whoever is below them.
 * Never what somebody else is paid or owed, an address, or anything about a customer.
 */
export const myAffiliateResponse = t.Object({
    asOf: t.String(),
    places: t.Array(
        t.Object({
            id: t.String(),
            name: t.String(),
            code: t.String(),
            url: t.String(),
            percentOff: t.Integer(),
            duration,
            durationMonths: t.Nullable(t.Integer()),
            hasDiscount: t.Boolean(),
            commissionBps: t.Integer(),
            earns: t.Boolean(),
            state: affiliateState,
            mayBringIn: t.Boolean(),
            canAdd: t.Boolean(),
            canLetAdd: t.Boolean(),
            addedBy: t.Nullable(t.String()),
            earnings: affiliateStats.properties.earnings,
            own: periods,
            elsewhere: t.Nullable(periods),
            total: periods,
            people: t.Array(
                t.Object({
                    id: t.String(),
                    parentId: t.String(),
                    name: t.Nullable(t.String()),
                    code: t.Nullable(t.String()),
                    url: t.Nullable(t.String()),
                    commissionBps: t.Integer(),
                    earns: t.Boolean(),
                    keepBps: t.Integer(),
                    mayBringIn: t.Boolean(),
                    state: affiliateState,
                    canChange: t.Boolean(),
                    canLetAdd: t.Boolean(),
                    canPause: t.Boolean(),
                    figures: periods,
                }),
            ),
            invitations: t.Array(
                t.Object({
                    id: t.String(),
                    email: t.String(),
                    code: t.String(),
                    commissionBps: t.Integer(),
                    keepBps: t.Integer(),
                    mayBringIn: t.Boolean(),
                    expiresAt: t.String(),
                }),
            ),
        }),
    ),
});

/* GET /billing/my-affiliate/here. */
export const isAffiliateResponse = t.Object({ affiliate: t.Boolean() });

/* A change below an affiliate, an invitation taken back or declined: nothing but that it is done. */
export const doneResponse = t.Object({ success: t.Literal(true) });

/* POST /billing/my-affiliate/invitations. */
export const affiliateInvitedResponse = t.Object({ id: t.String(), expiresAt: t.String() });

/* What an invitation offers, as it is shown and as it comes back with the yes. */
export const affiliateInviteTerms = t.Object({
    code: t.String({ maxLength: 32 }),
    commissionBps: t.Integer(),
    mayBringIn: t.Boolean(),
    percentOff: t.Integer(),
    duration,
    durationMonths: t.Nullable(t.Integer()),
    hasDiscount: t.Boolean(),
});

/* POST /billing/affiliate-invite/open (AffiliateInviteView). */
export const affiliateInviteResponse = t.Union([
    t.Object({
        state: t.Literal('open'),
        from: t.String(),
        terms: affiliateInviteTerms,
        url: t.String(),
        expiresAt: t.String(),
    }),
    t.Object({
        state: t.Union([t.Literal('other-address'), t.Literal('waiting'), t.Literal('gone')]),
    }),
]);

/* POST /billing/affiliate-invite/accept: their place. */
export const affiliateInviteAcceptedResponse = t.Object({ id: t.String() });

/* GET /billing/affiliates (AffiliateList): newest first, removed ones too. */
export const affiliatesResponse = t.Object({
    asOf: t.String(),
    affiliates: t.Array(affiliate),
    invitations: t.Array(
        t.Object({
            id: t.String(),
            affiliateId: t.String(),
            email: t.String(),
            code: t.String(),
            commissionBps: t.Integer(),
            mayBringIn: t.Boolean(),
            expiresAt: t.String(),
        }),
    ),
});

/* POST /billing/affiliates, PATCH /billing/affiliates/:id and POST /billing/affiliates/:id/move. */
export const affiliateResponse = affiliate;

/* GET /billing/affiliates/handle. */
export const handleResponse = t.Object({ free: t.Boolean() });

/* DELETE /billing/affiliates/:id: `ended` where something hangs on them, so they stay in the books. */
export const affiliateRemovedResponse = t.Object({
    removed: t.Union([t.Literal('deleted'), t.Literal('ended')]),
});

const amounts = t.Record(t.String(), t.Integer());

/* POST /billing/affiliates/:id/paid: what was marked paid, by currency. */
export const affiliatePaidResponse = t.Object({ paid: amounts });

/* GET /billing/affiliates/:id/orders (AffiliateOrders). Never who paid the order. */
export const affiliateOrdersResponse = t.Object({
    total: t.Integer(),
    pageSize: t.Integer(),
    orders: t.Array(
        t.Object({
            orderId: t.String(),
            currency: t.String(),
            netAmount: t.Integer(),
            amount: t.Integer(),
            state: t.Union([
                t.Literal('waiting'),
                t.Literal('ready'),
                t.Literal('disputed'),
                t.Literal('paid'),
            ]),
            due: t.Integer(),
            refunded: t.Nullable(t.Union([t.Literal('whole'), t.Literal('part')])),
            orderPaidAt: t.String(),
            readyAt: t.String(),
            paidAt: t.Nullable(t.String()),
            settledAt: t.Nullable(t.String()),
            parts: t.Array(
                t.Object({
                    affiliateId: t.String(),
                    name: t.String(),
                    rateBps: t.Nullable(t.Integer()),
                    amount: t.Integer(),
                }),
            ),
        }),
    ),
});

/* One thing as it was, or as it became: only the field its kind is about. */
const changeValue = t.Nullable(
    t.Object({
        bps: t.Optional(t.Integer()),
        code: t.Optional(t.String()),
        parent: t.Optional(t.Nullable(t.Object({ id: t.String(), name: t.Nullable(t.String()) }))),
        on: t.Optional(t.Boolean()),
        paid: t.Optional(amounts),
        off: t.Optional(amounts),
    }),
);

/* GET /billing/affiliates/changes (AffiliateChanges). */
export const affiliateChangesResponse = t.Object({
    total: t.Integer(),
    pageSize: t.Integer(),
    changes: t.Array(
        t.Object({
            id: t.Integer(),
            affiliateId: t.String(),
            affiliateName: t.String(),
            what: t.Union([
                t.Literal('added'),
                t.Literal('rate'),
                t.Literal('code'),
                t.Literal('place'),
                t.Literal('may-bring-in'),
                t.Literal('active'),
                t.Literal('ended'),
                t.Literal('earning-ended'),
                t.Literal('removed'),
                t.Literal('paid'),
            ]),
            before: changeValue,
            after: changeValue,
            by: t.Object({
                role: t.Union([
                    t.Literal('operator'),
                    t.Literal('above'),
                    t.Literal('self'),
                    t.Literal('system'),
                ]),
                name: t.Nullable(t.String()),
            }),
            at: t.String(),
        }),
    ),
});
