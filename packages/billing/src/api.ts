import type { CancellationReason, FamilyTier } from './protocol';

/*
 * What the billing pages need from the server. The web app implements it from
 * the same Eden Treaty client as the auth contract, so a changed route shows up
 * in its typecheck.
 */
export type Plan = {
    id: string;
    name: string;
    description: string | null;
    interval: 'month' | 'year';
    /* The price in the provider's default currency, minor units. */
    amount: number;
    currency: string;
    /* Every currency the plan is priced in, minor units by lowercase ISO code. */
    prices: Record<string, number>;
    quotaBytes: string;
    recommended: boolean;
};

/*
 * The public plan catalogue. `families` lists the family plans only where
 * this server serves families (GROUPS_ENABLED) and sells plans; it is empty
 * everywhere else, so a page cannot offer a plan the server would refuse.
 */
export type Catalogue = {
    enabled: boolean;
    freeQuotaBytes: string;
    plans: Plan[];
    families: FamilyPlan[];
};

/* A family plan: a fixed base and a per-member price beyond those included, per currency. */
export type FamilyPlan = {
    id: string;
    name: string;
    description: string | null;
    interval: 'month' | 'year';
    /* Family Plus, Pro or Max (`hushos_tier`); null for the single Family plan before the tiers. */
    tier: FamilyTier | null;
    /* The tier the pages lead with (`hushos_recommended`). */
    recommended: boolean;
    /* Minor units by lowercase ISO code; every plan has the provider's default currency. */
    prices: Record<string, { base: number; perMember: number }>;
    includedMembers: number;
    maxMembers: number;
    /* The family's whole pool, whatever the member count. */
    quotaBytes: string;
};

/*
 * What a family's billing page shows. Its `billing` holders and its payer get
 * the whole of it (`view: 'manage'`); any other member, a manager without
 * `billing` included, gets `FamilyPlanGlance`.
 */
export type GroupBillingSummary = FamilyBillingDetail | FamilyPlanGlance;

/*
 * A family plan Polar still holds that gives nothing, shown while no plan is live: its
 * payment didn't go through (`unpaid`, `incomplete`: `payment-failed`) or it is paused.
 * The pool and the extra places are gone meanwhile (docs/groups-design.md 3.5); a new
 * checkout ends it first. Absent from servers before this field.
 */
export type FamilyLapsedPlan = {
    productName: string;
    standing: 'payment-failed' | 'paused';
    /* Every such plan of the family (subscription ids): what a confirmed checkout ends. */
    ids: string[];
};

/* The lapsed plan as a member's glance carries it: no ids, and whether this person pays for it. */
export type FamilyLapsedGlance = {
    productName: string;
    standing: 'payment-failed' | 'paused';
} & (
    | {
          /* This person pays for it: it ends at once when they leave. */
          youPay: true;
          /* Every such plan's id, to confirm the leave by: only ever the payer's to see. */
          ids: string[];
      }
    | { youPay: false; ids?: never }
);

/*
 * What the family stores against what its plan holds. `filesBytes` is that without earlier
 * versions of files, which a plan needs no room for: what a smaller or a first one is held to.
 * Left out by a server that doesn't keep them, where that is all it stores.
 */
export type FamilyPool = { usedBytes: string; filesBytes?: string; quotaBytes: string };

/*
 * A member's view: the plan's name, the storage used and the pool's size,
 * and whether a plan is live at all, which is what keeps inviting, letting
 * people in and new family folders shut (the server refuses them anyway). No
 * prices, places, payer or state of the subscription.
 */
export type FamilyPlanGlance = {
    enabled: boolean;
    view: 'member';
    hasPlan: boolean;
    planName: string | null;
    /* While no plan is live: one Polar still holds whose payment failed, or that is paused. */
    lapsedPlan?: FamilyLapsedGlance | null;
    storage: FamilyPool | null;
    /* Absent with billing off. */
    usage?: FamilyUsage;
};

/*
 * Who stores what in the family's pool (docs/families-shared-pool.md 3.9). Every
 * figure but the caller's own is rounded on the server, so no other member's
 * exact usage reaches the browser.
 */
export type FamilyUsage = {
    /* The caller's own files (My files, its Trash and older versions), exact; null if not a member. */
    ownBytes: string | null;
    /* Every family folder together, in whole GiB rounded up. */
    foldersBytes: string;
    /*
     * For the organizer and every `members` or `billing` holder only (null for anyone
     * else): each active member's own files in whole GiB, rounded up, largest first;
     * "0" is anything under 1 GiB ("Under 1 GB"). Never names, counts or contents.
     */
    members: { userId: string; ownBytesRounded: string }[] | null;
};

export type FamilyBillingDetail = {
    enabled: boolean;
    view: 'manage';
    plans: FamilyPlan[];
    /* Who pays: the only person who can add or remove places, or open the portal. */
    payer: { userId: string; you: boolean } | null;
    subscription: {
        id: string;
        productId: string;
        productName: string;
        status: string;
        recurringInterval: string;
        amount: number | null;
        currency: string | null;
        units: number;
        /* Places paid for; fewer than `units` while a raise waits for the bank's confirmation. */
        paidUnits: number;
        /* A cut to this many places at the period's end; it already blocks new admissions. */
        pendingUnits: number | null;
        /* A smaller tier the family moves to at the period's end (a plan change at renewal). */
        pendingProductId: string | null;
        /*
         * The tier paid for: the product of the newest paid order. Another than `productId`
         * while an upgrade's charge waits for the bank (the family keeps this tier's pool, as
         * `storage` shows), and null while nothing is paid.
         */
        paidProductId: string | null;
        includedMembers: number;
        quotaBytes: string;
        /* With the end, what a raise is prorated over: the web quotes it with `quoteUnitsChange`. */
        currentPeriodStart: string;
        currentPeriodEnd: string;
        cancelAtPeriodEnd: boolean;
    } | null;
    /*
     * The plan the family had last, once none is live: it ran out or was
     * cancelled. Null while a plan is live, and for a family that never had one.
     */
    lastPlan: { productName: string; endedAt: string } | null;
    /*
     * While no plan is live: one Polar still holds whose payment failed, or that is paused.
     * The page shows it in place of `lastPlan`; choosing a plan ends it first.
     */
    lapsedPlan?: FamilyLapsedPlan | null;
    /*
     * The family's storage pool as Drive reads it: every family folder's bytes
     * against the pool's size (zero once a plan has ended). Null for a family
     * with no pool, made before this server sold plans and never on one: its
     * folders keep their own allowance.
     */
    storage: FamilyPool | null;
    /* Absent with billing off. */
    usage?: FamilyUsage;
    seats: { used: number; limit: number };
    /*
     * What one more place costs now, before tax and any discount: the rest of
     * this period at the per-member price, truncated to the minor unit as
     * Polar charges it.
     */
    nextPlace: { amount: number; currency: string } | null;
};

export type BillingSubscription = {
    id: string;
    productId: string;
    productName: string;
    status: string;
    recurringInterval: string;
    /* What the person actually pays, in the currency the checkout settled on. */
    amount: number | null;
    currency: string | null;
    quotaBytes: string;
    currentPeriodEnd: string;
    cancelAtPeriodEnd: boolean;
    endedAt: string | null;
};

export type BillingSummary = {
    enabled: boolean;
    hasCustomer: boolean;
    subscription: BillingSubscription | null;
    /* A plan chosen at signup and not yet taken to checkout. */
    intendedPlan: string | null;
    /*
     * A family tier chosen at signup (one the pricing page offers) and not yet opened: the app
     * lands on Create a family with it once, then forgets it (forgetIntendedFamily). Named
     * whether or not this server serves families, so the app can send them to Plans instead.
     */
    intendedFamily: {
        plan: string;
        /* The currency it was shown in on Pricing, while the plan is priced in it. */
        currency: string | null;
        /* How many people it was priced for there, while the plan can take them. */
        people: number | null;
    } | null;
    /*
     * The family whose plan this person's storage comes from, while their own
     * files draw from its pool; no personal plan can be bought meanwhile.
     */
    family: { name: string; planName: string | null } | null;
};

/* Referrals: a person's invite, and what it has earned. */
/* One kind of reward: how much has been earned, per event, and at most. */
export type RewardTotals = { count: number; bytes: string; bonusBytes: string; capBytes: string };

export type ReferralSummary = {
    code: string;
    /* The invite link, absolute. */
    url: string;
    joined: number;
    /* Storage earned when invited accounts were set up. */
    signup: RewardTotals;
    /* Storage earned when invited accounts first paid for a plan. */
    paid: RewardTotals;
    /* Always empty: an affiliate has a page of their own. A web app loaded before that reads it still. */
    affiliates: never[];
};

/*
 * By currency, in its smallest unit. A commission waits until its order can't be refunded any more,
 * is ready then, and paid once an operator marked it. What was paid out on an order refunded since comes
 * off `ready`, which is below zero where that is more than there is to pay. `nextReadyAt`: when the
 * first of what waits is ready; null too while it waits for a disputed payment.
 */
export type EarningTotals = Record<
    string,
    { waiting: number; nextReadyAt: string | null; ready: number; paid: number }
>;

export type AffiliateView = {
    id: string;
    name: string;
    slug: string;
    code: string;
    url: string;
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths: number | null;
    commissionBps: number;
    /* Whether their page and code work: neither they nor anybody above is paused, and they are still there. */
    live: boolean;
    /* Their own pause; somebody above who is paused stops them too (`live`). */
    active: boolean;
    /* Who they are below, and how deep: 1 is directly under HushOS, 3 the last. */
    parentId: string | null;
    level: number;
    /* Whether they may bring in affiliates of their own. */
    mayBringIn: boolean;
    /* Removed: they go on earning on customers they brought, until `earningEndedAt` if that is set. */
    endedAt: string | null;
    earningEndedAt: string | null;
    /* Whether anything hangs on them: removed, they stay in the books, where one unused is deleted. */
    used: boolean;
    /* Their account is gone; the name stays only while they are owed something. */
    accountDeleted: boolean;
    /* Which earnings are ready, to send back with what was paid; none when nothing is. */
    readyDigest: string | null;
    /* Whether the provider's checkout takes the code, or refuses it, as `live` says; false while it is being told. */
    codeSettled: boolean;
    userId: string | null;
    accountEmail: string | null;
    /* An email given before its account existed; linked, and cleared, when that account signs up. */
    pendingEmail: string | null;
    notes: string | null;
    providerDiscountId: string | null;
    createdAt: string;
    stats: { signups: number; orders: number; earnings: EarningTotals };
};

/*
 * What an affiliate sees on their own page. Whoever is below them, and further down, with name,
 * code, commission and what they brought the READER: never what anybody else is paid or owed, an
 * email, or anything of a customer.
 */
export type AffiliateFigures = {
    /* People who came through them. */
    brought: number;
    orders: number;
    /* What the reader earned by them, by currency, in its smallest unit. */
    earned: Record<string, number>;
};
/* The last 7 days, the last 30, and all there is. */
export type AffiliatePeriods = Record<'week' | 'month' | 'all', AffiliateFigures>;
/* `held`: their own code works, and somebody above is paused. */
export type AffiliateState = 'working' | 'paused' | 'held' | 'removed';
export type AffiliatePerson = {
    id: string;
    parentId: string;
    /* These three are null once their account was deleted. */
    name: string | null;
    code: string | null;
    url: string | null;
    commissionBps: number;
    /* Whether they get that commission: somebody removed may still. */
    earns: boolean;
    /* What the reader keeps of an order this person sells. */
    keepBps: number;
    mayBringIn: boolean;
    state: AffiliateState;
    /* Directly below the reader, who may change them now. */
    canChange: boolean;
    /* And may say whether they can add people: not on the last level, nor give what one hasn't. */
    canLetAdd: boolean;
    /* And may pause them, or have them work again: not after a pause of an operator's. */
    canPause: boolean;
    figures: AffiliatePeriods;
};
export type AffiliatePlace = {
    id: string;
    name: string;
    code: string;
    url: string;
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths: number | null;
    /* Whether a checkout takes anything off with this code. */
    hasDiscount: boolean;
    commissionBps: number;
    /* Whether people they brought still earn them anything; only an operator ends that. */
    earns: boolean;
    state: AffiliateState;
    mayBringIn: boolean;
    /* Whether they may add somebody now, and let them add people too: not from the last level. */
    canAdd: boolean;
    canLetAdd: boolean;
    addedBy: string | null;
    earnings: EarningTotals;
    /* By their own code, by people no longer below them, and by everybody together. */
    own: AffiliatePeriods;
    elsewhere: AffiliatePeriods | null;
    total: AffiliatePeriods;
    /* From the top down. */
    people: AffiliatePerson[];
    /* The open ones the reader sent, the oldest first. */
    invitations: AffiliateOpenInvitation[];
};
export type AffiliateOpenInvitation = {
    id: string;
    /* As the reader typed it. */
    email: string;
    code: string;
    commissionBps: number;
    keepBps: number;
    mayBringIn: boolean;
    expiresAt: string;
};
export type AffiliateInviteInput = {
    email: string;
    code: string;
    commissionBps: number;
    mayBringIn: boolean;
};
/* What somebody invited is offered now, sent back with their yes. */
export type AffiliateInviteTerms = {
    code: string;
    commissionBps: number;
    mayBringIn: boolean;
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths: number | null;
    /* Whether a checkout will take that off. */
    hasDiscount: boolean;
};
export type AffiliateInviteView =
    | {
          state: 'open';
          from: string;
          terms: AffiliateInviteTerms;
          url: string;
          expiresAt: string;
      }
    /* `waiting`: still open, and whoever sent it can't add people at the moment. */
    | { state: 'other-address' | 'waiting' | 'gone' };
export type AffiliatePage = { asOf: string; places: AffiliatePlace[] };
/* What the one above may change of somebody directly below them. */
export type AffiliatePersonPatch = {
    commissionBps?: number;
    code?: string;
    mayBringIn?: boolean;
    active?: boolean;
};

export type AffiliateInput = {
    name: string;
    slug: string;
    code: string;
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths?: number | null;
    commissionBps: number;
    userEmail?: string | null;
    notes?: string | null;
};

/*
 * Somebody to add. Below another one (`parentId`), the percentage and the duration are each as the
 * one at the top of that tree has them when left out; at the top, both have to be there. A duration
 * of some months always comes with its own number of them.
 */
export type NewAffiliate = Omit<AffiliateInput, 'percentOff' | 'duration'> &
    Partial<Pick<AffiliateInput, 'percentOff' | 'duration'>> & {
        parentId?: string | null;
        mayBringIn?: boolean;
    };
export type AffiliatePatch = Partial<AffiliateInput> & { active?: boolean; mayBringIn?: boolean };

/* An open invitation to a place below `affiliateId`, whoever sent it. */
export type AffiliateListedInvitation = Omit<AffiliateOpenInvitation, 'keepBps'> & {
    affiliateId: string;
};

/*
 * Every affiliate, removed ones too, the newest first, with what each is owed as of `asOf`, and the
 * open invitations, the oldest first.
 */
export type AffiliateList = {
    asOf: string;
    affiliates: AffiliateView[];
    invitations: AffiliateListedInvitation[];
};

/* What an operator was shown as ready, and paid: exactly that is marked, or nothing. */
export type ShownReady = { asOf: string; ready: Record<string, number>; digest: string };

export type AffiliateOrder = {
    /* The provider's id, to look the order up there. */
    orderId: string;
    currency: string;
    netAmount: number;
    /* This affiliate's own part, as it is after what was refunded, and where it stands. */
    amount: number;
    state: 'waiting' | 'ready' | 'disputed' | 'paid';
    /* What is still to be paid of it; below zero, what comes off their next payout. */
    due: number;
    /* Refunded, or lost in a dispute. */
    refunded: 'whole' | 'part' | null;
    orderPaidAt: string;
    readyAt: string;
    paidAt: string | null;
    /* The later payout that took in what was refunded after it. */
    settledAt: string | null;
    /* Everybody's part by now, the seller first. No rate on one from before it was kept. */
    parts: { affiliateId: string; name: string; rateBps: number | null; amount: number }[];
};
export type AffiliateOrders = { total: number; pageSize: number; orders: AffiliateOrder[] };

export type AffiliateChangeValue = {
    bps?: number;
    code?: string;
    /* Null: at the top, directly under HushOS. */
    parent?: { id: string; name: string | null } | null;
    on?: boolean;
    paid?: Record<string, number>;
    /* What came off in it for refunded orders. */
    off?: Record<string, number>;
};
export type AffiliateChange = {
    id: number;
    affiliateId: string;
    affiliateName: string;
    what:
        | 'added'
        | 'rate'
        | 'code'
        | 'place'
        | 'may-bring-in'
        | 'active'
        | 'ended'
        | 'earning-ended'
        | 'removed'
        | 'paid';
    before: AffiliateChangeValue | null;
    after: AffiliateChangeValue | null;
    /* No name: their account is gone, or it was no person (`system`). */
    by: { role: 'operator' | 'above' | 'self' | 'system'; name: string | null };
    at: string;
};
export type AffiliateChanges = { total: number; pageSize: number; changes: AffiliateChange[] };

/* What a landing page shows: the offer, and the plans with the discount applied. */
/* What a discount does: a share of the price, or an amount in one currency, for how long. */
export type DiscountTerms =
    | {
          type: 'percentage';
          percentOff: number;
          duration: 'once' | 'forever' | 'repeating';
          durationMonths: number | null;
      }
    | {
          type: 'fixed';
          amount: number;
          currency: string;
          duration: 'once' | 'forever' | 'repeating';
          durationMonths: number | null;
      };

/*
 * A page at /go/<slug>: a creator's (their slug or code), or a code the
 * operator made at Polar and shared as a link. Either way, signing up from it
 * carries the code to checkout.
 */
export type OfferLanding = {
    kind: 'affiliate' | 'code';
    /* The creator's name, or the discount's name at the provider. */
    name: string;
    code: string;
    /* Null for a creator without a discount at the provider: checkout would take nothing off. */
    terms: DiscountTerms | null;
    endsAt: string | null;
    /* Plans the offer is limited to, by product id; empty means every paid plan. */
    productIds: string[];
    catalogue: Catalogue;
};

export type ReferralLanding = {
    inviter: string;
    bonusBytes: string;
    paidBonusBytes: string;
    freeBytes: string;
};

/*
 * What a code at sign-up stands for: a friend's invite, or an offer in the words of its /go page.
 * `code` is the one to keep, whichever of a creator's code and slug was given.
 */
export type SignupInvite =
    | {
          kind: 'friend';
          code: string;
          inviter: string;
          /* What the new account gets; '0' where the server gives nothing. */
          bonusBytes: string;
          /* Whether the inviter gets it too: not once they have earned all they can. */
          both: boolean;
      }
    | {
          kind: 'offer';
          code: string;
          name: string;
          /* Null where checkout would take nothing off: the code still counts for the creator. */
          terms: DiscountTerms | null;
          /* False when it is for other plans than the one picked, and `terms` is null for that. */
          coversPlan: boolean;
      };
/* `busy`: it can't be told now, as this address asked too often or the provider didn't answer. */
export type SignupInviteAnswer = SignupInvite | 'unknown' | 'busy';

export interface GrowthApi {
    referrals(): Promise<ReferralSummary>;
    /* Keeps an offer's code for the signed-in person's next checkout. */
    rememberCoupon(code: string): Promise<{ code: string }>;
    /* An affiliate's own page. Refused (404) for an account that is none. */
    ownAffiliate(): Promise<AffiliatePage>;
    /* Whether there is one to go to. */
    isAffiliate(): Promise<{ affiliate: boolean }>;
    changePerson(id: string, patch: AffiliatePersonPatch): Promise<{ success: true }>;
    removePerson(id: string): Promise<{ success: true }>;
    /* Sends an invitation to a place below one of their own (`placeId`), and takes one back. */
    invitePerson(
        placeId: string,
        input: AffiliateInviteInput,
    ): Promise<{ id: string; expiresAt: string }>;
    takeBackInvitation(id: string): Promise<{ success: true }>;
    /* An invitation by its link: what it offers this account, their yes, and a no by anybody who has it. */
    openInvite(token: string): Promise<AffiliateInviteView>;
    acceptInvite(input: {
        token: string;
        name: string;
        shown: AffiliateInviteTerms;
    }): Promise<{ id: string }>;
    declineInvite(token: string): Promise<{ success: true }>;
    listAffiliates(): Promise<AffiliateList>;
    createAffiliate(input: NewAffiliate): Promise<AffiliateView>;
    updateAffiliate(id: string, patch: AffiliatePatch): Promise<AffiliateView>;
    /* Below another one, or to the top (null), with everybody below them. */
    moveAffiliate(id: string, parentId: string | null): Promise<AffiliateView>;
    /*
     * `deleted`: nothing ever came of them, and their code is free again. Else `ended`: their page
     * and code stop for good, and they go on earning on customers they brought unless `stopEarning`.
     */
    removeAffiliate(
        id: string,
        options?: { stopEarning?: boolean },
    ): Promise<{ removed: 'deleted' | 'ended' }>;
    /* Anybody's open invitation. */
    takeBackAnyInvitation(id: string): Promise<{ success: true }>;
    /* Refused if what is ready isn't what was shown. */
    markAffiliatePaid(id: string, shown: ShownReady): Promise<{ paid: Record<string, number> }>;
    affiliateOrders(id: string, offset?: number): Promise<AffiliateOrders>;
    affiliateChanges(options?: { affiliate?: string; offset?: number }): Promise<AffiliateChanges>;
    /* Whether a slug or code is free, `except` an affiliate's own; saving checks again. */
    affiliateHandle(
        value: string,
        except?: string,
        signal?: AbortSignal,
    ): Promise<{ free: boolean }>;
}

/* A family's plan (`/api/billing/groups/:id`); only its payer changes it. */
export interface GroupBillingApi {
    summary(groupId: string): Promise<GroupBillingSummary>;
    /* Polar's hosted checkout; whoever starts it becomes the family's payer. */
    /*
     * `endLapsed`: the lapsed plans (subscription ids, `FamilyLapsedPlan.ids`) the person
     * confirmed end now. Unless they are exactly the family's, it is refused with code
     * `ends-lapsed` and nothing is ended.
     * `units`: the places to buy; without them, the plan's included ones.
     */
    checkout(
        groupId: string,
        productId: string,
        currency?: string,
        endLapsed?: string[],
        units?: number,
    ): Promise<{ url: string }>;
    /*
     * More places are charged at once; fewer are scheduled for the period's
     * end. `url` is the portal when the bank wants the payer to confirm.
     */
    setUnits(
        groupId: string,
        units: number,
        /* The count the payer saw: a raise from another one is refused (409), never re-aimed. */
        from?: number,
    ): Promise<{ billing: GroupBillingSummary; url: string | null; confirmPayment?: true }>;
    /*
     * Moves the family to another tier of the same billing period: a bigger
     * one now, charged prorated; a smaller one at the period's end; its own
     * tier withdraws a scheduled move. `url` is the portal when the bank wants
     * the payer to confirm the charge.
     */
    changePlan(
        groupId: string,
        productId: string,
    ): Promise<{
        billing: GroupBillingSummary;
        url: string | null;
        confirmPayment?: true;
        when: 'now' | 'renewal' | 'kept';
    }>;
    portal(groupId: string): Promise<{ url: string }>;
    sync(groupId: string): Promise<GroupBillingSummary>;
    /* The payer sets the plan to end at its period's end (the reason goes to Polar), or takes that back. */
    cancel(
        groupId: string,
        input: { reason?: CancellationReason; comment?: string },
    ): Promise<{ billing: GroupBillingSummary }>;
    resume(groupId: string): Promise<{ billing: GroupBillingSummary }>;
}

export interface BillingApi {
    catalogue(): Promise<Catalogue>;
    summary(): Promise<BillingSummary>;
    /* `url` is Polar's checkout, or its portal when a switch needs the bank's confirmation. */
    checkout(
        productId: string,
        currency?: string,
    ): Promise<{ url: string | null; confirmPayment?: boolean }>;
    portal(): Promise<{ url: string }>;
    sync(): Promise<BillingSummary>;
    cancel(input: { reason?: CancellationReason; comment?: string }): Promise<BillingSummary>;
    resume(): Promise<BillingSummary>;
    /* The family tier chosen at signup has been opened; it isn't offered again. */
    forgetIntendedFamily(): Promise<{ success: true }>;
}
