import {
    and,
    count,
    countDistinct,
    desc,
    eq,
    inArray,
    isNull,
    ne,
    notLike,
    or,
    type SQL,
    sql,
    sum,
} from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { db } from './client';
import {
    accountIntents,
    affiliateEarnings,
    affiliateWithdrawnOrders,
    affiliates,
    personalWorkspaces,
    referralCodes,
    referralRewards,
    referrals,
    storageEntitlements,
    users,
} from './schema';

/*
 * Referrals and affiliates. Attribution is written once per account, at
 * sign-up, from the code the person arrived with. Storage rewards become
 * ordinary entitlements, so the allowance needs nothing new to count them;
 * affiliate earnings are one row per paid order, keyed by the order, so a
 * replayed webhook cannot pay a commission twice.
 */

// No 0/o, 1/l/i: a code is read aloud and typed on phones.
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const CODE_LENGTH = 8;

function randomCode() {
    const bytes = crypto.getRandomValues(new Uint8Array(CODE_LENGTH));
    return Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
}

export function normalizeReferralCode(raw: string) {
    return raw.trim().toLowerCase();
}
export function normalizeAffiliateCode(raw: string) {
    return raw.trim().toUpperCase();
}
export function normalizeSlug(raw: string) {
    return raw.trim().toLowerCase();
}

/* A person's invite code, minted on first use. */
export async function ensureReferralCode(userId: string) {
    const [existing] = await db
        .select({ code: referralCodes.code })
        .from(referralCodes)
        .where(eq(referralCodes.userId, userId));
    if (existing) return existing.code;
    for (let attempt = 0; attempt < 5; attempt++) {
        const [row] = await db
            .insert(referralCodes)
            .values({ userId, code: randomCode() })
            .onConflictDoNothing()
            .returning({ code: referralCodes.code });
        if (row) return row.code;
        // Either the code collided (try another) or a concurrent call won (read it).
        const [won] = await db
            .select({ code: referralCodes.code })
            .from(referralCodes)
            .where(eq(referralCodes.userId, userId));
        if (won) return won.code;
    }
    throw new Error('Could not mint a referral code.');
}

export type ResolvedCode =
    | { kind: 'user'; userId: string; name: string; code: string }
    | { kind: 'affiliate'; affiliate: typeof affiliates.$inferSelect };

/* What a code the person typed or carried in a link points at, if anything live. */
export async function resolveCode(raw: string): Promise<ResolvedCode | null> {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return null;
    const [byUser] = await db
        .select({ userId: referralCodes.userId, name: users.name, code: referralCodes.code })
        .from(referralCodes)
        .innerJoin(users, eq(users.id, referralCodes.userId))
        .where(
            and(eq(referralCodes.code, normalizeReferralCode(trimmed)), isNull(users.suspendedAt)),
        );
    if (byUser) return { kind: 'user', ...byUser };
    const [affiliate] = await db
        .select()
        .from(affiliates)
        .where(
            and(eq(affiliates.code, normalizeAffiliateCode(trimmed)), eq(affiliates.active, true)),
        );
    return affiliate ? { kind: 'affiliate', affiliate } : null;
}

/*
 * Records who a new account arrived through. Once per account, never oneself,
 * and only for a code that resolves; anything else is silently no attribution.
 */
export async function attributeSignup(input: { userId: string; code: string }) {
    const resolved = await resolveCode(input.code);
    if (!resolved) return null;
    if (resolved.kind === 'user' && resolved.userId === input.userId) return null;
    const [row] = await db
        .insert(referrals)
        .values(
            resolved.kind === 'user'
                ? {
                      referredUserId: input.userId,
                      kind: 'user',
                      referrerUserId: resolved.userId,
                      code: resolved.code,
                  }
                : {
                      referredUserId: input.userId,
                      kind: 'affiliate',
                      affiliateId: resolved.affiliate.id,
                      code: resolved.affiliate.code,
                  },
        )
        .onConflictDoNothing({ target: referrals.referredUserId })
        .returning();
    return row ?? null;
}

type RewardSide = 'referrer' | 'referred' | 'referrer-paid';

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/*
 * The storage an account holds from invites, one row per friend and side, from the entitlements
 * the allowance counts: the limits and the Invite friends page add up the same figures as the
 * account's storage does.
 */
const fromInvites = (userId: string) =>
    and(
        eq(personalWorkspaces.userId, userId),
        eq(storageEntitlements.source, 'referral'),
        isNull(storageEntitlements.revokedAt),
    );
async function heldRewards(tx: Transaction | typeof db, userId: string) {
    const rows = await tx
        .select({
            reference: storageEntitlements.sourceReference,
            bytes: storageEntitlements.quotaBytes,
        })
        .from(storageEntitlements)
        .innerJoin(
            personalWorkspaces,
            eq(personalWorkspaces.workspaceId, storageEntitlements.workspaceId),
        )
        .where(fromInvites(userId));
    // `referral:<referral id>:<side>`, as grantOnce writes it.
    return rows.map(({ reference, bytes }) => {
        const [, referralId, side] = reference.split(':');
        return { referralId: referralId!, side: side as RewardSide, bytes };
    });
}

function totalOf(held: Awaited<ReturnType<typeof heldRewards>>, side: RewardSide) {
    const rows = held.filter((row) => row.side === side);
    return { count: rows.length, bytes: rows.reduce((total, row) => total + row.bytes, 0n) };
}

/*
 * Holds both people of a referral for the transaction, then the referral, in the order an
 * account's deletion takes them, so what the inviter holds is counted by one grant at a time.
 */
async function lockReferral(tx: Transaction, where: SQL | undefined) {
    const [found] = await tx
        .select({ referred: referrals.referredUserId, referrer: referrals.referrerUserId })
        .from(referrals)
        .where(where);
    if (!found) return null;
    const people = found.referrer ? [found.referred, found.referrer] : [found.referred];
    await tx
        .select({ id: users.id })
        .from(users)
        .where(inArray(users.id, people))
        .orderBy(users.id)
        .for('no key update');
    const [referral] = await tx.select().from(referrals).where(where).for('update');
    return referral ?? null;
}

/* One reward: an entitlement the allowance counts, and the row that says why. Once per referral and side. */
async function grantOnce(
    tx: Transaction,
    referralId: string,
    userId: string,
    side: RewardSide,
    quotaBytes: bigint,
) {
    const [already] = await tx
        .select({ id: referralRewards.id })
        .from(referralRewards)
        .where(and(eq(referralRewards.referralId, referralId), eq(referralRewards.side, side)));
    if (already) return false;
    const [personal] = await tx
        .select({ workspaceId: personalWorkspaces.workspaceId })
        .from(personalWorkspaces)
        .where(eq(personalWorkspaces.userId, userId));
    if (!personal) return false;
    const [entitlement] = await tx
        .insert(storageEntitlements)
        .values({
            workspaceId: personal.workspaceId,
            source: 'referral',
            sourceReference: `referral:${referralId}:${side}`,
            quotaBytes,
        })
        .onConflictDoNothing({ target: storageEntitlements.sourceReference })
        .returning({ id: storageEntitlements.id });
    await tx.insert(referralRewards).values({
        referralId,
        userId,
        side,
        quotaBytes,
        entitlementId: entitlement?.id ?? null,
    });
    return true;
}

type SignupBonus = { bonusBytes: bigint; signupCapBytes: bigint };

/*
 * What a sign-up through this person's code gives each side: the new account the bonus always,
 * the inviter while the total they have earned from sign-ups stays under the cap. The one rule
 * both for granting it and for what sign-up says it will be.
 */
async function signupRewards(
    tx: Transaction | typeof db,
    // Null once the inviter's account is gone: the friend keeps theirs.
    inviterUserId: string | null,
    { bonusBytes, signupCapBytes }: SignupBonus,
) {
    if (bonusBytes <= 0n) return { referred: 0n, referrer: 0n };
    if (!inviterUserId) return { referred: bonusBytes, referrer: 0n };
    const earned = totalOf(await heldRewards(tx, inviterUserId), 'referrer').bytes;
    return {
        referred: bonusBytes,
        referrer: earned + bonusBytes <= signupCapBytes ? bonusBytes : 0n,
    };
}

export const signupRewardsOf = (inviterUserId: string, bonus: SignupBonus) =>
    signupRewards(db, inviterUserId, bonus);

/* Storage for a user-to-user referral at sign-up, each side at most once per referral. */
export async function grantReferralRewards(input: SignupBonus & { referralId: string }) {
    return db.transaction(async (tx) => {
        const referral = await lockReferral(tx, eq(referrals.id, input.referralId));
        if (!referral || referral.kind !== 'user') return { referrer: false, referred: false };
        const { id, referredUserId, referrerUserId } = referral;
        const gives = await signupRewards(tx, referrerUserId, input);
        const referred =
            gives.referred > 0n &&
            (await grantOnce(tx, id, referredUserId, 'referred', gives.referred));
        const referrer =
            referrerUserId !== null &&
            gives.referrer > 0n &&
            (await grantOnce(tx, id, referrerUserId, 'referrer', gives.referrer));
        return { referrer, referred };
    });
}

/*
 * Storage for the inviter when someone they invited pays for a plan for the
 * first time: once per invited account, while the total earned this way
 * stays under its own cap. Nothing for the payer; they have their plan.
 */
export async function grantPaidReferralReward(input: {
    referredUserId: string;
    bonusBytes: bigint;
    paidCapBytes: bigint;
}) {
    return db.transaction(async (tx) => {
        const referral = await lockReferral(
            tx,
            and(eq(referrals.referredUserId, input.referredUserId), eq(referrals.kind, 'user')),
        );
        if (!referral?.referrerUserId) return false;
        const earned = totalOf(
            await heldRewards(tx, referral.referrerUserId),
            'referrer-paid',
        ).bytes;
        if (earned + input.bonusBytes > input.paidCapBytes) return false;
        return grantOnce(
            tx,
            referral.id,
            referral.referrerUserId,
            'referrer-paid',
            input.bonusBytes,
        );
    });
}

/*
 * What a person sees on their Referrals page. A friend who deleted their account still counts
 * as joined while the storage they brought is held; who they were is gone with them.
 */
export async function getReferralSummary(userId: string) {
    const code = await ensureReferralCode(userId);
    const held = await heldRewards(db, userId);
    // One statement, so a friend is counted once whether their account is there or just gone.
    const friends = unionAll(
        db
            .select({ id: sql<string>`${referrals.id}::text`.as('id') })
            .from(referrals)
            .where(eq(referrals.referrerUserId, userId)),
        db
            .select({
                id: sql<string>`split_part(${storageEntitlements.sourceReference}, ':', 2)`.as(
                    'id',
                ),
            })
            .from(storageEntitlements)
            .innerJoin(
                personalWorkspaces,
                eq(personalWorkspaces.workspaceId, storageEntitlements.workspaceId),
            )
            // The account's own bonus, for having joined, is about whoever invited it.
            .where(
                and(
                    fromInvites(userId),
                    notLike(storageEntitlements.sourceReference, '%:referred'),
                ),
            ),
    ).as('friends');
    const [joined] = await db.select({ value: countDistinct(friends.id) }).from(friends);
    const [arrivedThrough] = await db
        .select({ kind: referrals.kind, createdAt: referrals.createdAt })
        .from(referrals)
        .where(eq(referrals.referredUserId, userId));
    return {
        code,
        joined: joined?.value ?? 0,
        signup: totalOf(held, 'referrer'),
        paid: totalOf(held, 'referrer-paid'),
        arrivedThrough: arrivedThrough ?? null,
    };
}

/* The code a person signed up with and has not checked out on yet. */
export async function pendingReferralCode(userId: string) {
    const [row] = await db
        .select({ code: accountIntents.referralCode })
        .from(accountIntents)
        .where(and(eq(accountIntents.userId, userId), isNull(accountIntents.consumedAt)));
    return row?.code ?? null;
}

export type AffiliateInput = {
    name: string;
    slug: string;
    code: string;
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths: number | null;
    commissionBps: number;
    userId: string | null;
    pendingEmail?: string | null;
    notes: string | null;
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
/* The database itself, or a transaction holding the affiliate lock. */
export type Executor = typeof db | Tx;

/*
 * One affiliate's terms change one change at a time: a transaction-scoped
 * advisory lock keyed by the affiliate's id, held while `run` reads the row,
 * asks the provider, and writes. Two changes that each read, sent the provider
 * their merged terms and wrote would otherwise leave the provider with one set
 * and the row with another. The lock is held across the provider's call, which
 * is admin-only, rare and per affiliate. A change that finds it held is refused
 * at once rather than queued: a waiter would hold a pooled connection for as
 * long as the provider takes. A hash collision only refuses a second affiliate.
 */
export const AFFILIATE_LOCK_SPACE = 0x61666c74;

/* Another change of this affiliate holds the lock. */
export class AffiliateBusyError extends Error {
    constructor() {
        super('This affiliate is being changed.');
        this.name = 'AffiliateBusyError';
    }
}

/*
 * Everything `run` reads or writes goes through `tx`, never the global `db`:
 * the lock is held for the whole transaction, and a second connection asked
 * for inside it could wait on a pool that is full.
 */
export async function withAffiliateLock<T>(id: string, run: (tx: Tx) => Promise<T>) {
    return db.transaction(async (tx) => {
        const taken = await tx.execute<{ locked: boolean }>(
            sql`select pg_try_advisory_xact_lock(${AFFILIATE_LOCK_SPACE}::int, hashtext(${id})) as locked`,
        );
        if (!taken.rows[0]?.locked) throw new AffiliateBusyError();
        return run(tx);
    });
}

export async function createAffiliate(
    input: AffiliateInput & { providerDiscountId: string | null },
) {
    const [row] = await db
        .insert(affiliates)
        .values({
            ...input,
            slug: normalizeSlug(input.slug),
            code: normalizeAffiliateCode(input.code),
        })
        .returning();
    return row!;
}

export async function updateAffiliate(
    id: string,
    patch: Partial<AffiliateInput> & {
        active?: boolean;
        providerDiscountId?: string | null;
    },
    executor: Executor = db,
) {
    const [row] = await executor
        .update(affiliates)
        .set({
            ...patch,
            ...(patch.slug !== undefined ? { slug: normalizeSlug(patch.slug) } : {}),
            ...(patch.code !== undefined ? { code: normalizeAffiliateCode(patch.code) } : {}),
            updatedAt: new Date(),
        })
        .where(eq(affiliates.id, id))
        .returning();
    return row ?? null;
}

/*
 * Removes the affiliate and what pointed at them: the attributions of the
 * people who signed up through them (their accounts stay; an affiliate
 * attribution carries no reward) and the ledger of their earnings.
 */
export async function deleteAffiliate(id: string, executor: Executor = db) {
    return executor.transaction(async (tx) => {
        await tx.delete(referrals).where(eq(referrals.affiliateId, id));
        const rows = await tx
            .delete(affiliates)
            .where(eq(affiliates.id, id))
            .returning({ id: affiliates.id });
        return rows.length > 0;
    });
}

/*
 * `forUpdate` locks the row to the transaction's end: an earning recorded for
 * it meanwhile waits on its foreign key, and after a removal fails, instead of
 * being deleted with the affiliate unseen.
 */
export async function getAffiliate(
    id: string,
    executor: Executor = db,
    options: { forUpdate?: boolean } = {},
) {
    const query = executor.select().from(affiliates).where(eq(affiliates.id, id));
    const [row] = await (options.forUpdate ? query.for('update') : query);
    return row ?? null;
}

/* The public landing page's affiliate: live ones only. */
export async function getAffiliateBySlug(slug: string) {
    const [row] = await db
        .select()
        .from(affiliates)
        .where(and(eq(affiliates.slug, normalizeSlug(slug)), eq(affiliates.active, true)));
    return row ?? null;
}

/*
 * Any affiliate, paused or not, whose slug or code this is. The offer page
 * asks before falling back to the provider's discount codes, so pausing a
 * creator takes their page down instead of leaving it up under their code.
 * `except` leaves one affiliate out, in the query itself: a handle can be one
 * affiliate's slug and another's code, and the row left out must not hide the other.
 */
export async function findAffiliateByHandle(
    handle: string,
    except?: string,
    executor: Executor = db,
) {
    const [row] = await executor
        .select()
        .from(affiliates)
        .where(
            and(
                or(
                    eq(affiliates.slug, normalizeSlug(handle)),
                    eq(affiliates.code, normalizeAffiliateCode(handle)),
                ),
                except ? ne(affiliates.id, except) : undefined,
            ),
        )
        .limit(1);
    return row ?? null;
}

/*
 * Creators an operator gave an email before its account existed, linked once
 * it does. Done when the links are read, not at sign-up: an account made while
 * the operator's save waits on the provider exists before the row it should
 * link to, and a step at sign-up that failed would never run again. Every
 * account verified its email before it was created, so only the address's
 * owner can take the link. This one is for one account, reading its own page.
 */
export async function linkPendingAffiliates(userId: string) {
    const rows = await db
        .update(affiliates)
        .set({ userId, pendingEmail: null, updatedAt: new Date() })
        .from(users)
        .where(
            and(
                eq(users.id, userId),
                eq(affiliates.pendingEmail, users.normalizedEmail),
                isNull(affiliates.userId),
            ),
        )
        .returning({ id: affiliates.id });
    return rows.length;
}

/* Every pending creator whose account now exists: the operator's list reads this first. */
export async function linkAllPendingAffiliates() {
    const rows = await db
        .update(affiliates)
        .set({ userId: sql`${users.id}`, pendingEmail: null, updatedAt: new Date() })
        .from(users)
        .where(and(eq(users.normalizedEmail, affiliates.pendingEmail), isNull(affiliates.userId)))
        .returning({ id: affiliates.id });
    return rows.length;
}

/* Every creator an account runs, as its own page lists them: the oldest first. */
export async function listAffiliatesForUser(userId: string) {
    return db
        .select()
        .from(affiliates)
        .where(eq(affiliates.userId, userId))
        .orderBy(affiliates.createdAt, affiliates.id);
}

export async function findAffiliateByDiscount(providerDiscountId: string) {
    const [row] = await db
        .select()
        .from(affiliates)
        .where(eq(affiliates.providerDiscountId, providerDiscountId));
    return row ?? null;
}

/* The affiliate a paying customer arrived through, if any. */
export async function findAffiliateForCustomer(userId: string) {
    const [row] = await db
        .select({ affiliate: affiliates })
        .from(referrals)
        .innerJoin(affiliates, eq(affiliates.id, referrals.affiliateId))
        .where(and(eq(referrals.referredUserId, userId), eq(referrals.kind, 'affiliate')));
    return row?.affiliate ?? null;
}

export type EarningTotals = Record<string, { unpaid: number; paid: number }>;

async function earningTotals(affiliateId: string, executor: Executor = db): Promise<EarningTotals> {
    const rows = await executor
        .select({
            currency: affiliateEarnings.currency,
            paid: sql<boolean>`${affiliateEarnings.paidAt} is not null`,
            total: sum(affiliateEarnings.commissionAmount),
        })
        .from(affiliateEarnings)
        .where(eq(affiliateEarnings.affiliateId, affiliateId))
        .groupBy(affiliateEarnings.currency, sql`${affiliateEarnings.paidAt} is not null`);
    const totals: EarningTotals = {};
    for (const row of rows) {
        totals[row.currency] ??= { unpaid: 0, paid: 0 };
        totals[row.currency]![row.paid ? 'paid' : 'unpaid'] += Number(row.total ?? 0);
    }
    return totals;
}

export async function affiliateStats(affiliateId: string, executor: Executor = db) {
    const [signups] = await executor
        .select({ value: count() })
        .from(referrals)
        .where(eq(referrals.affiliateId, affiliateId));
    const [orders] = await executor
        .select({ value: count() })
        .from(affiliateEarnings)
        .where(eq(affiliateEarnings.affiliateId, affiliateId));
    return {
        signups: signups?.value ?? 0,
        orders: orders?.value ?? 0,
        earnings: await earningTotals(affiliateId, executor),
    };
}

export async function listAffiliates() {
    const rows = await db.select().from(affiliates).orderBy(desc(affiliates.createdAt));
    return Promise.all(rows.map(async (row) => ({ ...row, stats: await affiliateStats(row.id) })));
}

/* The commission on an order's net amount, in its smallest unit: rounded down. */
export function commissionFor(netAmount: number, commissionBps: number) {
    return Math.floor((netAmount * commissionBps) / 10_000);
}

/* An earning whose affiliate was removed while its order was on the way. */
export class AffiliateGoneError extends Error {
    constructor(options?: { cause?: unknown }) {
        super('The affiliate was removed.', options);
        this.name = 'AffiliateGoneError';
    }
}

const EARNING_AFFILIATE_KEY = 'affiliate_earnings_affiliate_id_affiliates_id_fkey';
const EARNING_ACCOUNT_KEY = 'affiliate_earnings_user_id_users_id_fkey';

/* The foreign key a driver error says was violated, within a few causes; null for anything else. */
function violatedForeignKey(error: unknown) {
    let at = error;
    for (let depth = 0; depth < 5 && at && typeof at === 'object'; depth++) {
        const { code, constraint } = at as { code?: unknown; constraint?: unknown };
        if (code === '23503') return typeof constraint === 'string' ? constraint : null;
        at = (at as { cause?: unknown }).cause;
    }
    return null;
}

/*
 * One order's earning, recorded or withdrawn: both take this lock first, so a commission is never
 * recorded after the order was refunded whole (withdrawEarning), however their deliveries race.
 */
const EARNING_LOCK_SPACE = 0x6561726e;
const lockOrder = (tx: Tx, orderId: string) =>
    tx.execute(sql`select pg_advisory_xact_lock(${EARNING_LOCK_SPACE}::int, hashtext(${orderId}))`);

/*
 * Commission on one paid order. The order id is unique, so a replayed
 * webhook or a second attribution path records nothing the second time. Nothing either for an
 * order HushOS refunded whole: withdrawEarning kept it, and a delivery that arrives after (or
 * raced it) finds it under the same lock.
 * An account deleted while the order was on its way leaves the earning with no account, as
 * `on delete set null` leaves every earlier one: commission is owed whether or not the buyer still
 * has an account. An affiliate removed meanwhile throws AffiliateGoneError: there is nothing left
 * to record it on.
 */
export async function recordEarning(input: {
    affiliateId: string;
    orderId: string;
    userId: string | null;
    currency: string;
    netAmount: number;
    commissionBps: number;
}): Promise<typeof affiliateEarnings.$inferSelect | null> {
    if (input.netAmount <= 0) return null;
    const commission = commissionFor(input.netAmount, input.commissionBps);
    const record = (userId: string | null) =>
        db.transaction(async (tx) => {
            await lockOrder(tx, input.orderId);
            const [withdrawn] = await tx
                .select({ orderId: affiliateWithdrawnOrders.orderId })
                .from(affiliateWithdrawnOrders)
                .where(eq(affiliateWithdrawnOrders.orderId, input.orderId));
            if (withdrawn) return null;
            const [row] = await tx
                .insert(affiliateEarnings)
                .values({
                    affiliateId: input.affiliateId,
                    orderId: input.orderId,
                    userId,
                    currency: input.currency,
                    netAmount: input.netAmount,
                    commissionAmount: commission,
                })
                .onConflictDoNothing({ target: affiliateEarnings.orderId })
                .returning();
            return row ?? null;
        });
    try {
        return await record(input.userId);
    } catch (error) {
        // Told apart by the constraint's name. The customer deleted their account since paying (a
        // late delivery): the commission is still the affiliate's, recorded with nobody named, as a
        // deletion leaves an earning already recorded. The affiliate removed: nothing to record it on.
        const key = violatedForeignKey(error);
        if (key === EARNING_ACCOUNT_KEY && input.userId) return record(null);
        if (key === EARNING_AFFILIATE_KEY) throw new AffiliateGoneError({ cause: error });
        throw error;
    }
}

/*
 * An order HushOS refunds whole (a payment on a plan nothing could be given for): its affiliate's
 * commission is taken back while it is unpaid, and the order kept (affiliate_withdrawn_orders) so
 * no later delivery records one. `paid`: it had already been paid out, so it stays, marked
 * (`order_refunded_at`) for an operator to settle with the affiliate; said once, the first time,
 * and `none` on every later call.
 */
export async function withdrawEarning(orderId: string) {
    return db.transaction(async (tx) => {
        await lockOrder(tx, orderId);
        await tx.insert(affiliateWithdrawnOrders).values({ orderId }).onConflictDoNothing();
        const removed = await tx
            .delete(affiliateEarnings)
            .where(and(eq(affiliateEarnings.orderId, orderId), isNull(affiliateEarnings.paidAt)))
            .returning({ id: affiliateEarnings.id });
        if (removed.length) return 'withdrawn' as const;
        const marked = await tx
            .update(affiliateEarnings)
            .set({ orderRefundedAt: new Date() })
            .where(
                and(
                    eq(affiliateEarnings.orderId, orderId),
                    isNull(affiliateEarnings.orderRefundedAt),
                ),
            )
            .returning({ id: affiliateEarnings.id });
        return marked.length ? ('paid' as const) : ('none' as const);
    });
}

export async function listEarnings(affiliateId: string, limit = 100) {
    return db
        .select()
        .from(affiliateEarnings)
        .where(eq(affiliateEarnings.affiliateId, affiliateId))
        .orderBy(desc(affiliateEarnings.createdAt))
        .limit(limit);
}

/* An operator has paid the affiliate everything owed so far. */
export async function markEarningsPaid(affiliateId: string) {
    const rows = await db
        .update(affiliateEarnings)
        .set({ paidAt: new Date() })
        .where(
            and(eq(affiliateEarnings.affiliateId, affiliateId), isNull(affiliateEarnings.paidAt)),
        )
        .returning({ id: affiliateEarnings.id });
    return rows.length;
}

/* The account behind an email, for linking a creator to their affiliate record. */
export async function findUserIdByEmail(normalizedEmail: string, executor: Executor = db) {
    const [row] = await executor
        .select({ id: users.id })
        .from(users)
        .where(eq(users.normalizedEmail, normalizedEmail));
    return row?.id ?? null;
}

/*
 * A signed-in person opened a creator's page: their next checkout should carry
 * that code. Kept as the account's pending intent, which checkout consumes;
 * a plan chosen earlier stays with it. A code already used is kept anew: a
 * checkout uses it up on opening, so one closed without paying would lose it.
 */
export async function rememberCoupon(userId: string, code: string) {
    await db
        .insert(accountIntents)
        .values({ userId, referralCode: code, source: 'coupon' })
        .onConflictDoUpdate({
            target: accountIntents.userId,
            set: { referralCode: code, source: 'coupon', consumedAt: null },
        });
}
