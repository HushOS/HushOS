import { createHash } from 'node:crypto';
import {
    and,
    asc,
    count,
    countDistinct,
    desc,
    eq,
    gt,
    inArray,
    isNotNull,
    isNull,
    lte,
    ne,
    notLike,
    or,
    type SQL,
    type SQLWrapper,
    sql,
} from 'drizzle-orm';
import { unionAll } from 'drizzle-orm/pg-core';
import { broughtIn } from './affiliate-brought';
import {
    disputed,
    due,
    dueNow,
    earned,
    leftOf,
    orderGone,
    orderPartlyGone,
    paidOut,
    refundsOfOrder,
} from './affiliate-due';
import { noteRefundedWhole } from './affiliate-refunds';
import { db } from './client';
import {
    accountEnrollments,
    accountIntents,
    type AffiliateChangeKind,
    type AffiliateChangeValue,
    affiliateChanges,
    affiliateCustomers,
    affiliateEarnings,
    affiliateFormerHandles,
    affiliateInvitations,
    affiliateOrderRefunds,
    affiliatePastDiscounts,
    affiliateWithdrawnOrders,
    affiliates,
    type DiscountRefusal,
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
 * affiliate earnings are written once per paid order, a row for the seller and
 * one for each affiliate above them, so a replayed webhook cannot pay a
 * commission twice.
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

/*
 * A person's invite code, minted on first use. One that is somebody's code already, or was, or is
 * held for somebody invited, isn't given out. No lock keeps it so until it is written: of 31^8
 * codes, one picked in the same moment is no case.
 */
export async function ensureReferralCode(userId: string) {
    const [existing] = await db
        .select({ code: referralCodes.code })
        .from(referralCodes)
        .where(eq(referralCodes.userId, userId));
    if (existing) return existing.code;
    for (let attempt = 0; attempt < 5; attempt++) {
        const code = randomCode();
        if ((await handleHolder(code)) || (await wasSomebodyElses(code, null, db))) continue;
        const [row] = await db
            .insert(referralCodes)
            .values({ userId, code })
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

/*
 * An affiliate whose page and code work: neither paused nor gone, and nobody above them paused.
 * An operator's pause stops the whole branch below at once, and resuming brings it back.
 */
export const live = and(
    eq(affiliates.active, true),
    isNull(affiliates.endedAt),
    sql`not exists (
        select 1 from ${affiliates} up left join ${affiliates} top on top.id = up.parent_id
        where up.id = ${affiliates.parentId} and not (up.active and coalesce(top.active, true))
    )`,
);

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
        .where(and(eq(affiliates.code, normalizeAffiliateCode(trimmed)), live));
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

/* Another change of this affiliate holds the lock; of `handles`, another save of a slug or code. */
export class AffiliateBusyError extends Error {
    constructor(readonly handles = false) {
        super(
            handles
                ? 'The slug or code of an affiliate is being saved.'
                : 'This affiliate is being changed.',
        );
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

/* One for every slug and code there is. */
export const HANDLES_LOCK_SPACE = 0x68616e64;
const HANDLES_WAIT = '5s';

/*
 * Holds every affiliate's slug and code still to the end of `tx`. Whoever writes one takes this
 * before asking whether it is free, so the answer holds until it is written, and nothing is refused
 * here that Polar has taken already. Taken after withAffiliateLock's and before any row of a tree;
 * no order takes it.
 */
export async function holdHandles(tx: Tx) {
    const { rows } = await tx.execute<{ was: string }>(
        sql`select current_setting('lock_timeout') as was, set_config('lock_timeout', ${HANDLES_WAIT}, true)`,
    );
    await tx
        .execute(sql`select pg_advisory_xact_lock(${HANDLES_LOCK_SPACE}::int, 0)`)
        .catch((error: unknown) => {
            throw driverError(error, '55P03') ? new AffiliateBusyError(true) : error;
        });
    await tx.execute(sql`select set_config('lock_timeout', ${rows[0]!.was}, true)`);
}

/* `run` with every slug and code held (holdHandles), all of it through `tx`. */
export async function withHandlesHeld<T>(run: (tx: Tx) => Promise<T>) {
    return db.transaction(async (tx) => {
        await holdHandles(tx);
        return run(tx);
    });
}

/* Who made a change, for the record of them. */
export type ChangedBy = { role: 'operator' | 'above' | 'self' | 'system'; userId: string | null };
const SYSTEM: ChangedBy = { role: 'system', userId: null };
/* One change to a tree: who, and the one moment everything it does is of. */
type Change = { by: ChangedBy; at: SQL };
type Affiliate = typeof affiliates.$inferSelect;

/* A change to the tree that can't be: what is in its way, and whose. */
export class AffiliateRuleError extends Error {
    constructor(
        readonly rule:
            | 'above-rate'
            | 'too-deep'
            | 'own-branch'
            | 'already-in-tree'
            | 'gone'
            | 'ended'
            | 'last-level'
            // Only of a change by the one above:
            | 'not-below'
            | 'lowest-rate'
            | 'no-right'
            | 'operators-choice'
            | 'taken',
        /* Of `above-rate`: whose rate is the limit. */
        readonly above?: { name: string; commissionBps: number },
        options?: { cause?: unknown },
    ) {
        super(`An affiliate can't be placed or paid so: ${rule}.`, options);
        this.name = 'AffiliateRuleError';
    }
}

/* This moment by the database's clock. As text, since a Date would lose the microseconds. */
async function clockNow(executor: Executor) {
    const { rows } = await executor.execute<{ at: string }>(
        sql`select clock_timestamp()::text as at`,
    );
    return sql`${rows[0]!.at}::timestamptz`;
}

/*
 * The moment of a change, taken once its tree is held: later than every change to it before, and
 * the same for everybody it touches, so no order is split by half of one.
 */
const changeNow = async (tx: Tx, by: ChangedBy): Promise<Change> => ({
    by,
    at: await clockNow(tx),
});

async function record(
    tx: Tx,
    { id, name }: Pick<Affiliate, 'id' | 'name'>,
    { by, at }: Change,
    what: AffiliateChangeKind,
    before: AffiliateChangeValue | null,
    after: AffiliateChangeValue | null,
) {
    const [row] = await tx
        .insert(affiliateChanges)
        .values({
            affiliateId: id,
            affiliateName: name,
            what,
            before,
            after,
            actorRole: by.role,
            actorUserId: by.userId,
            at,
        })
        .returning({ id: affiliateChanges.id });
    return row!.id;
}

/*
 * Holds an affiliate's whole tree against every other change to it, by its top one's row, and
 * reads the affiliate again under that. `key`: the change writes the top one's own place, or
 * deletes it; an order being recorded for the tree is then waited for. Everything that takes rows
 * of a tree takes the top one's first and goes down.
 */
export async function lockTree(tx: Tx, id: string, key = false): Promise<Affiliate | null> {
    const [seen] = await tx
        .select({ treeId: affiliates.treeId })
        .from(affiliates)
        .where(eq(affiliates.id, id));
    if (!seen) return null;
    await tx
        .select({ id: affiliates.id })
        .from(affiliates)
        .where(eq(affiliates.id, seen.treeId!))
        .for(key ? 'update' : 'no key update');
    const [row] = await tx.select().from(affiliates).where(eq(affiliates.id, id));
    // Moved to another tree while this waited. Taking that one too, with this one held, could end
    // in a deadlock with whoever moves between them: refused, to try again.
    if (row && row.treeId !== seen.treeId) throw new AffiliateBusyError();
    return row ?? null;
}

/* Whether this account's place, which works, is the one directly above. */
async function aboveOf(row: Affiliate | null, userId: string | null, executor: Executor) {
    if (!row?.parentId || row.endedAt || !userId) return null;
    const [above] = await executor
        .select({ mayBringIn: affiliates.mayBringIn })
        .from(affiliates)
        .where(and(eq(affiliates.id, row.parentId), eq(affiliates.userId, userId), live));
    return above ?? null;
}
export const isAbove = async (userId: string, id: string) =>
    (await aboveOf(await getAffiliate(id), userId, db)) !== null;

/* The least anybody above can leave somebody. */
export const LOWEST_COMMISSION_BPS = 100;

/*
 * What an affiliate may do to somebody else's place, asked once its tree is held: only to those
 * directly below their own, and nothing an operator decided the other way. Whose place it is not,
 * and one that isn't there, get the same answer.
 */
async function allowed(
    tx: Tx,
    row: Affiliate | null,
    by: ChangedBy,
    patch: { commissionBps?: number; mayBringIn?: boolean; active?: boolean } = {},
) {
    if (by.role !== 'above') return;
    const above = await aboveOf(row, by.userId, tx);
    if (!row || !above) throw new AffiliateRuleError('not-below');
    const { commissionBps: bps } = patch;
    if (bps !== undefined && bps !== row.commissionBps && bps < LOWEST_COMMISSION_BPS)
        throw new AffiliateRuleError('lowest-rate');
    const gives = patch.mayBringIn && !row.mayBringIn;
    if (gives && !above.mayBringIn) throw new AffiliateRuleError('no-right');
    const resumes = patch.active && !row.active;
    if (!gives && !resumes) return;
    const chose = (await operatorsChoices([row.id], tx))(row.id);
    if ((gives && chose.right) || (resumes && chose.pause))
        throw new AffiliateRuleError('operators-choice');
}

/*
 * Whether an operator was the last to decide on somebody's right to add people, and on their pause:
 * that isn't undone by whoever is above. A pause from before changes were written down was an operator's.
 */
export async function operatorsChoices(ids: string[], executor: Executor = db) {
    const rows = await executor
        .selectDistinctOn([affiliateChanges.affiliateId, affiliateChanges.what], {
            id: affiliateChanges.affiliateId,
            what: affiliateChanges.what,
            role: affiliateChanges.actorRole,
        })
        .from(affiliateChanges)
        .where(
            and(
                inArray(affiliateChanges.affiliateId, ids),
                inArray(affiliateChanges.what, ['may-bring-in', 'active']),
            ),
        )
        .orderBy(affiliateChanges.affiliateId, affiliateChanges.what, desc(affiliateChanges.id));
    const last = new Map(rows.map(({ id, what, role }) => [`${what} ${id}`, role]));
    return (id: string) => ({
        right: last.get(`may-bring-in ${id}`) === 'operator',
        pause: (last.get(`active ${id}`) ?? 'operator') === 'operator',
    });
}

/*
 * Slugs and codes are one kind of handle, in one spelling. Kept for good, so by no key: every process
 * and every restart has to find it again, and a server without OPAQUE_SERVER_SETUP has no key that
 * stays. Whoever reads the table can tell of a code they guess that somebody used it once, and of
 * nobody whose account was deleted that it was theirs.
 */
const handleHash = (handle: string) =>
    createHash('sha256')
        .update(`affiliate-handle:${normalizeAffiliateCode(handle)}`)
        .digest();

/* Written with the change that gives them up, while every handle is held or its row is locked. */
async function giveUpHandles(tx: Tx, affiliateId: string | null, handles: string[]) {
    const hashes = new Map(handles.map((handle) => [normalizeAffiliateCode(handle), handle]));
    if (hashes.size)
        await tx
            .insert(affiliateFormerHandles)
            .values(
                [...hashes.values()].map((handle) => ({
                    handleHash: handleHash(handle),
                    affiliateId,
                })),
            )
            .onConflictDoUpdate({
                target: affiliateFormerHandles.handleHash,
                set: { affiliateId },
            });
}

/*
 * Whether a slug or code was somebody else's before than `id`'s (null: a new one's): not one for an
 * affiliate to give to anybody but them. Codes given up before they were kept so are in the record of
 * changes: one that was changed, and the last one of somebody deleted.
 */
export async function wasSomebodyElses(handle: string, id: string | null, executor: Executor) {
    const { rows } = await executor.execute<{ was: boolean }>(sql`select exists (
        select 1 from ${affiliateFormerHandles} f
        where f.handle_hash = ${handleHash(handle)} and (f.affiliate_id = ${id}::uuid) is not true
    ) or exists (
        select 1 from ${affiliateChanges} c
        where c.what in ('code', 'removed') and c.before ->> 'code' = ${normalizeAffiliateCode(handle)}
            and (c.affiliate_id = ${id}::uuid) is not true
    ) as was`);
    return rows[0]!.was;
}

/* An affiliate and everybody below them. */
const branchOf = (id: string) => sql`(
    with recursive branch as (
        select a.id from ${affiliates} a where a.id = ${id}
        union all
        select a.id from ${affiliates} a join branch on a.parent_id = branch.id
    )
    select id from branch
)`;

/* A unique index says the person already has a place in that tree; anything else is thrown on. */
function placeRefused(error: unknown): never {
    let at = error;
    for (let depth = 0; depth < 5 && at && typeof at === 'object'; depth++) {
        const { constraint, cause } = at as { constraint?: unknown; cause?: unknown };
        if (constraint === 'affiliates_person_idx')
            throw new AffiliateRuleError('already-in-tree', undefined, { cause: error });
        at = cause;
    }
    throw error;
}

/*
 * Puts an affiliate, with everybody below them, under `parent`, or at the top of a tree of their
 * own. One statement, so the place of each still fits the one above when the foreign key looks.
 * The caller holds both trees.
 */
async function place(tx: Tx, row: Affiliate, parent: Affiliate | null, change: Change) {
    if (row.parentId === (parent?.id ?? null)) return;
    const branch = await tx
        .select({
            id: affiliates.id,
            name: affiliates.name,
            level: affiliates.level,
            mayBringIn: affiliates.mayBringIn,
        })
        .from(affiliates)
        .where(sql`${affiliates.id} in ${branchOf(row.id)}`)
        .orderBy(asc(affiliates.level), asc(affiliates.id))
        .for('update');
    if (parent && branch.some(({ id }) => id === parent.id))
        throw new AffiliateRuleError('own-branch');
    const down = (parent?.level ?? 0) + 1 - row.level;
    if (branch.some(({ level }) => level + down > 3)) throw new AffiliateRuleError('too-deep');
    if (parent && row.commissionBps > parent.commissionBps)
        throw new AffiliateRuleError('above-rate', parent);
    const tree = parent?.treeId ?? row.id;
    try {
        await tx
            .update(affiliates)
            .set({
                level: sql`${affiliates.level} + ${down}::int`,
                parentId: sql`case when ${affiliates.id} = ${row.id}::uuid then ${parent?.id ?? null}::uuid else ${affiliates.parentId} end`,
                topId: sql`nullif(${tree}::uuid, ${affiliates.id})`,
                mayBringIn: sql`${affiliates.mayBringIn} and ${affiliates.level} + ${down}::int < 3`,
                updatedAt: new Date(),
            })
            .where(
                inArray(
                    affiliates.id,
                    branch.map(({ id }) => id),
                ),
            );
    } catch (error) {
        placeRefused(error);
    }
    await record(
        tx,
        row,
        change,
        'place',
        { parentId: row.parentId },
        { parentId: parent?.id ?? null },
    );
    // Whoever comes to the last level can't bring in others there.
    for (const one of branch)
        if (one.mayBringIn && one.level + down === 3)
            await record(tx, one, change, 'may-bring-in', { on: true }, { on: false });
}

/*
 * Whoever was directly below one who goes comes under the one above, with the rate they have: never
 * more than theirs was, which was never more than the one above has. With nobody above, each is at
 * the top of a tree of their own, directly under HushOS.
 */
async function handUp(tx: Tx, row: Affiliate, change: Change) {
    const below = await tx
        .select()
        .from(affiliates)
        .where(eq(affiliates.parentId, row.id))
        .orderBy(asc(affiliates.createdAt), asc(affiliates.id));
    if (!below.length) return;
    const [above] = row.parentId
        ? await tx.select().from(affiliates).where(eq(affiliates.id, row.parentId))
        : [];
    for (const one of below) await place(tx, one, above ?? null, change);
}

/*
 * An affiliate an operator enrols, or one who said yes to somebody above them (`parentId`): one
 * level below that one, in the same tree, at no more than their rate. `agreed` makes the discount
 * at the provider, once the rules here have let them through, and answers its id; it throws to
 * undo it. Orders of the tree go on meanwhile: no row is held that they wait for.
 */
export async function createAffiliate(
    input: AffiliateInput & {
        providerDiscountId: string | null;
        parentId?: string | null;
        mayBringIn?: boolean;
        origin?: 'enrolled' | 'invited';
    },
    by: ChangedBy = SYSTEM,
    executor: Executor = db,
    agreed?: () => Promise<string | null>,
) {
    const { parentId, ...values } = input;
    return executor.transaction(async (tx) => {
        const parent = parentId ? await lockTree(tx, parentId) : null;
        if (parentId && (!parent || parent.endedAt)) throw new AffiliateRuleError('gone');
        if (parent && parent.level === 3) throw new AffiliateRuleError('too-deep');
        if (parent && parent.level === 2 && input.mayBringIn)
            throw new AffiliateRuleError('last-level');
        if (parent && input.commissionBps > parent.commissionBps)
            throw new AffiliateRuleError('above-rate', parent);
        const [placed] = await tx
            .insert(affiliates)
            .values({
                ...values,
                slug: normalizeSlug(input.slug),
                code: normalizeAffiliateCode(input.code),
                ...(parent
                    ? { parentId: parent.id, topId: parent.treeId, level: parent.level + 1 }
                    : {}),
            })
            .returning()
            .catch(placeRefused);
        let row = placed!;
        const providerDiscountId = await agreed?.();
        if (providerDiscountId)
            [row] = (await tx
                .update(affiliates)
                .set({ providerDiscountId })
                .where(eq(affiliates.id, row.id))
                .returning()) as [Affiliate];
        await record(tx, row, await changeNow(tx, by), 'added', null, {
            bps: row.commissionBps,
            code: row.code,
            parentId: row.parentId,
        });
        return row;
    });
}

/*
 * Changes an affiliate's columns, and writes down who changed a rate, a code or a right. Nobody has
 * more than the one above: a rate over theirs is refused, and one lowered below what somebody
 * further down has brings those down to it. A new rate counts for orders paid from now on.
 * `agreed` asks whoever else has to take the change (the provider), once the rules here have let it
 * through; it throws to undo it. The change counts from their yes, and orders go on meanwhile.
 */
export async function updateAffiliate(
    id: string,
    patch: Partial<AffiliateInput> & {
        active?: boolean;
        providerDiscountId?: string | null;
        mayBringIn?: boolean;
    },
    executor: Executor = db,
    by: ChangedBy = SYSTEM,
    agreed?: () => Promise<void>,
) {
    return executor.transaction(async (tx) => {
        const was = await lockTree(tx, id);
        await allowed(tx, was, by, patch);
        if (!was) return null;
        const { code, slug, ...rest } = patch;
        const { commissionBps: bps } = patch;
        const lowered: Affiliate[] = [];
        // Whoever was removed keeps a rate, for the customers they brought, and nothing that works:
        // what the provider has of them is only ever ended.
        const kept = ['name', 'percentOff', 'duration', 'durationMonths', 'active'] as const;
        if (
            was.endedAt &&
            (patch.mayBringIn ||
                kept.some((key) => patch[key] !== undefined && patch[key] !== was[key]) ||
                (code !== undefined && normalizeAffiliateCode(code) !== was.code) ||
                (slug !== undefined && normalizeSlug(slug) !== was.slug))
        )
            throw new AffiliateRuleError('ended');
        if (bps !== undefined && bps > was.commissionBps && was.parentId) {
            const [above] = await tx
                .select()
                .from(affiliates)
                .where(eq(affiliates.id, was.parentId));
            if (above && bps > above.commissionBps)
                throw new AffiliateRuleError('above-rate', above);
        }
        if (patch.mayBringIn && was.level === 3) throw new AffiliateRuleError('last-level');
        if (bps !== undefined && bps < was.commissionBps) {
            const over = await tx
                .select()
                .from(affiliates)
                .where(
                    and(
                        sql`${affiliates.id} in ${branchOf(id)}`,
                        ne(affiliates.id, id),
                        gt(affiliates.commissionBps, bps),
                    ),
                )
                .orderBy(asc(affiliates.level), asc(affiliates.id));
            lowered.push(...over);
            for (const one of over)
                await tx
                    .update(affiliates)
                    .set({ commissionBps: bps, updatedAt: new Date() })
                    .where(eq(affiliates.id, one.id));
        }
        const save = async (columns: Partial<Affiliate>) => {
            const [row] = await tx
                .update(affiliates)
                .set({ ...columns, updatedAt: new Date() })
                .where(eq(affiliates.id, id))
                .returning()
                .catch(placeRefused);
            return row!;
        };
        let now = await save(rest);
        await agreed?.();
        // Only now: a row whose unique columns change holds back every order recorded for it.
        if (code !== undefined || slug !== undefined)
            now = await save({
                ...(slug !== undefined ? { slug: normalizeSlug(slug) } : {}),
                ...(code !== undefined ? { code: normalizeAffiliateCode(code) } : {}),
            });
        const has = [now.code, now.slug.toUpperCase()];
        const left = [was.code, was.slug].filter((one) => !has.includes(one.toUpperCase()));
        await giveUpHandles(tx, id, left);
        // Once nothing is left to wait for, not when Polar said yes: until the commit an order is
        // split by the old rates, so one paid before this moment always is, whenever it is
        // delivered. That each order has one split counts for more than the seconds in between.
        const change = await changeNow(tx, by);
        for (const one of lowered)
            await record(tx, one, change, 'rate', { bps: one.commissionBps }, { bps });
        if (was.providerDiscountId && now.providerDiscountId !== was.providerDiscountId)
            await tx
                .insert(affiliatePastDiscounts)
                .values({ providerDiscountId: was.providerDiscountId, affiliateId: id })
                .onConflictDoNothing();
        if (now.commissionBps !== was.commissionBps)
            await record(
                tx,
                now,
                change,
                'rate',
                { bps: was.commissionBps },
                { bps: now.commissionBps },
            );
        if (now.code !== was.code)
            await record(tx, now, change, 'code', { code: was.code }, { code: now.code });
        if (now.mayBringIn !== was.mayBringIn)
            await record(
                tx,
                now,
                change,
                'may-bring-in',
                { on: was.mayBringIn },
                { on: now.mayBringIn },
            );
        if (now.active !== was.active)
            await record(tx, now, change, 'active', { on: was.active }, { on: now.active });
        // What it was, and everybody below whose rate went down with it as they were: to be told.
        const { userId, commissionBps, active } = was;
        return { ...now, was: { userId, commissionBps, active }, lowered };
    });
}

/*
 * Moves an affiliate, and everybody below them, under another one, or to the top (`parentId` null).
 * What orders paid so far earned stays with whoever earned it.
 */
export async function moveAffiliate(id: string, parentId: string | null, by: ChangedBy) {
    return db.transaction(async (tx) => {
        // Both trees, the one with the lower id first, so two moves never wait for each other.
        const tops = await tx
            .selectDistinct({ id: affiliates.treeId })
            .from(affiliates)
            .where(inArray(affiliates.id, parentId ? [id, parentId] : [id]));
        await tx
            .select({ id: affiliates.id })
            .from(affiliates)
            .where(
                inArray(
                    affiliates.id,
                    tops.map((top) => top.id!),
                ),
            )
            .orderBy(asc(affiliates.id))
            .for('update');
        const [row] = await tx.select().from(affiliates).where(eq(affiliates.id, id));
        if (!row) return null;
        if (row.endedAt) throw new AffiliateRuleError('ended');
        const [parent] = parentId
            ? await tx.select().from(affiliates).where(eq(affiliates.id, parentId))
            : [];
        // One of them changed trees while this waited, as in lockTree.
        const held = new Set(tops.map((top) => top.id));
        if (!held.has(row.treeId) || (parent && !held.has(parent.treeId)))
            throw new AffiliateBusyError();
        if (parentId && (!parent || parent.endedAt)) throw new AffiliateRuleError('gone');
        await place(tx, row, parent ?? null, await changeNow(tx, by));
        return getAffiliate(id, tx);
    });
}

/*
 * An affiliate removed by the one above, or gone by themselves: their page and code stop, and those
 * below them come under the one above. Orders from customers they already brought go on earning
 * them their commission, so nobody gains by removing somebody who sells; `stopEarning`, an
 * operator's choice and nobody else's, ends that too, for orders paid from now on. What is owed
 * stays owed.
 */
export async function endAffiliate(
    id: string,
    by: ChangedBy,
    { stopEarning = false }: { stopEarning?: boolean } = {},
    executor: Executor = db,
) {
    return executor.transaction(async (tx) => {
        const row = await lockTree(tx, id, true);
        await allowed(tx, row, by);
        const stops = stopEarning && by.role !== 'above';
        return row && endPlace(tx, row, await changeNow(tx, by), stops);
    });
}

/* Ends a place whose tree the caller holds. */
async function endPlace(tx: Tx, row: Affiliate, change: Change, stopEarning: boolean) {
    const ends = !row.endedAt;
    const stops = stopEarning && !row.earningEndedAt;
    if (!ends && !stops) return row;
    await handUp(tx, row, change);
    const [now] = await tx
        .update(affiliates)
        .set({
            mayBringIn: false,
            ...(ends ? { endedAt: change.at } : {}),
            ...(stops ? { earningEndedAt: change.at } : {}),
            updatedAt: new Date(),
        })
        .where(eq(affiliates.id, row.id))
        .returning();
    if (row.mayBringIn) await record(tx, now!, change, 'may-bring-in', { on: true }, { on: false });
    if (ends) await record(tx, now!, change, 'ended', null, null);
    // Nobody can come under a place that is gone.
    if (ends)
        await tx.delete(affiliateInvitations).where(eq(affiliateInvitations.affiliateId, row.id));
    if (stops) await record(tx, now!, change, 'earning-ended', null, null);
    return now!;
}

/* What stands where a deleted account's name was. */
export const GONE_AFFILIATE = 'Deleted affiliate';

/*
 * An account that said yes to somebody above is being deleted (deleteAccount, in its transaction):
 * its place ends, wherever it is by now, with nobody left to pay for later orders. Its page and
 * code often hold a name: both become neutral here at once, and at the provider by settleDiscount.
 * Its own name stays only while something is owed, or nobody would know whom to pay. One an
 * operator enrolled stays, wherever it was moved, as an agreement is behind it.
 */
export async function endAffiliatesOf(tx: Tx, userId: string) {
    const places = await tx
        .select({ id: affiliates.id, treeId: affiliates.treeId })
        .from(affiliates)
        .where(and(eq(affiliates.userId, userId), eq(affiliates.origin, 'invited')))
        .orderBy(asc(affiliates.treeId), asc(affiliates.id));
    // Every tree before the moment is taken, in the order moveAffiliate takes two.
    for (const { id } of places) await lockTree(tx, id, true);
    if (!places.length) return;
    const change = await changeNow(tx, SYSTEM);
    for (const { id } of places) {
        const [row] = await tx.select().from(affiliates).where(eq(affiliates.id, id));
        if (!row) continue;
        await endPlace(tx, row, change, true);
        const gone = `gone-${randomCode()}`;
        const code = normalizeAffiliateCode(gone.replace('-', ''));
        await tx
            .update(affiliates)
            .set({
                slug: gone,
                code,
                pendingEmail: null,
                accountDeletedAt: change.at,
                // Whatever the provider said before, it has the old name and code: asked anew.
                providerDiscountWorks: null,
                providerDiscountRefused: null,
                updatedAt: new Date(),
            })
            .where(eq(affiliates.id, id));
        // Nobody's any more, and nobody else's either: with no account left to have them back. Also
        // the codes before it, which are in the record of changes alone where a server from before
        // they were kept changed them, and go from there below.
        const { rows: codes } = await tx.execute<{ code: string }>(sql`
            select distinct of.value ->> 'code' as code
            from ${affiliateChanges} c, lateral (values (c.before), (c.after)) as of(value)
            where c.affiliate_id = ${id} and of.value ? 'code'`);
        await tx
            .update(affiliateFormerHandles)
            .set({ affiliateId: null })
            .where(eq(affiliateFormerHandles.affiliateId, id));
        await giveUpHandles(tx, null, [row.code, row.slug, ...codes.map((one) => one.code)]);
        await tx.update(referrals).set({ code }).where(eq(referrals.affiliateId, id));
        for (const side of ['before', 'after'] as const)
            await tx
                .update(affiliateChanges)
                .set({
                    [side]: sql`jsonb_set(${affiliateChanges[side]}, '{code}', to_jsonb(${code}::text))`,
                })
                .where(
                    and(
                        eq(affiliateChanges.affiliateId, id),
                        sql`${affiliateChanges[side]} ? 'code'`,
                    ),
                );
        // Kept for a sign-up or a checkout still to come, as forgetInviter has it, enrollments first.
        const typed = [row.code, row.slug.toUpperCase()];
        await tx
            .update(accountEnrollments)
            .set({ intent: sql`${accountEnrollments.intent} - 'referral'` })
            .where(inArray(sql`upper(${accountEnrollments.intent}->>'referral')`, typed));
        await tx
            .update(accountIntents)
            .set({ referralCode: null })
            .where(inArray(sql`upper(${accountIntents.referralCode})`, typed));
    }
    await forgetPaidNames(
        tx,
        places.map(({ id }) => id),
    );
}

/*
 * Affiliates whose account was deleted and who are owed nothing any more: their name and the notes
 * on them go, here and from the record of changes.
 */
export async function forgetPaidNames(executor: Executor = db, ids?: string[]) {
    return executor.transaction(async (tx) => {
        const gone = await tx
            .update(affiliates)
            .set({ name: GONE_AFFILIATE, notes: null, updatedAt: new Date() })
            .where(
                and(
                    ids ? inArray(affiliates.id, ids) : undefined,
                    isNotNull(affiliates.accountDeletedAt),
                    or(ne(affiliates.name, GONE_AFFILIATE), isNotNull(affiliates.notes)),
                    sql`not exists (
                        select 1 from ${affiliateEarnings}
                        left join ${affiliateOrderRefunds} on ${refundsOfOrder}
                        where ${affiliateEarnings.affiliateId} = ${affiliates.id}
                        group by ${affiliateEarnings.currency} having sum(${due}) > 0
                    )`,
                ),
            )
            .returning({ id: affiliates.id });
        if (gone.length)
            await tx
                .update(affiliateChanges)
                .set({ affiliateName: GONE_AFFILIATE })
                .where(
                    inArray(
                        affiliateChanges.affiliateId,
                        gone.map(({ id }) => id),
                    ),
                );
        return gone.length;
    });
}

/*
 * Whether anything hangs on an affiliate: they earned, also from an order refunded since, somebody
 * signed up through them or paid an order with their code, or somebody was below them once. Such a
 * place is ended and stays; only one that never came to anything goes. An order that earned nothing
 * (a whole month off) from before those were kept is known to the provider alone, which counts who
 * used the discount; of an earlier discount nobody can ask it any more, so having had one is enough.
 */
// A change without a place above is an unknown among them: no is then unknown too, and means no.
const inBooks = (id: SQL) => sql<boolean>`coalesce(${id} in (
    select affiliate_id from ${affiliateEarnings}
    union all select affiliate_id from ${referrals}
    union all select affiliate_id from ${affiliateCustomers}
    union all select unnest(affiliate_ids) from ${affiliateWithdrawnOrders}
    union all select affiliate_id from ${affiliatePastDiscounts}
    union all select (before ->> 'parentId')::uuid from ${affiliateChanges}
    union all select (after ->> 'parentId')::uuid from ${affiliateChanges}
), false)`;
export async function hasBooks(id: string, executor: Executor = db) {
    const { rows } = await executor.execute<{ has: boolean }>(
        sql`select ${inBooks(sql`${id}::uuid`)} as has`,
    );
    return rows[0]!.has;
}

/* An affiliate's discount: what the provider should say of it, and what it last did. */
export type DiscountState = {
    id: string;
    discountId: string;
    name: string;
    code: string;
    /* Whether the code should be redeemable, which is whether the place works. */
    wanted: boolean;
    works: boolean | null;
    refused: DiscountRefusal | null;
    accountDeleted: boolean;
};
const unsettled = and(
    isNotNull(affiliates.providerDiscountId),
    sql`${affiliates.providerDiscountWorks} is distinct from (${live})`,
);

/* Affiliates whose code works here and not at the provider, or the other way round. `due`: only those it is time to ask for. */
export async function unsettledDiscounts({ ids, due }: { ids?: string[]; due?: boolean } = {}) {
    if (ids && !ids.length) return [];
    const rows = await db
        .select({ id: affiliates.id })
        .from(affiliates)
        .where(
            and(
                unsettled,
                ids ? inArray(affiliates.id, ids) : undefined,
                due
                    ? sql`coalesce((${affiliates.providerDiscountRefused} ->> 'nextAt')::timestamptz <= clock_timestamp(), true)`
                    : undefined,
            ),
        )
        .orderBy(asc(affiliates.level), asc(affiliates.id));
    return rows.map(({ id }) => id);
}

/*
 * Before the provider is asked: from here until its answer is written, nobody knows what it holds,
 * also if this process ends in between. False where it already says what it should.
 */
export async function askForDiscount(id: string) {
    const rows = await db
        .update(affiliates)
        .set({ providerDiscountWorks: null })
        .where(and(eq(affiliates.id, id), unsettled))
        .returning({ id: affiliates.id });
    return rows.length > 0;
}

export async function discountState(id: string, executor: Executor): Promise<DiscountState | null> {
    const [row] = await executor
        .select({
            id: affiliates.id,
            discountId: affiliates.providerDiscountId,
            name: affiliates.name,
            code: affiliates.code,
            wanted: sql<boolean>`${live}`,
            works: affiliates.providerDiscountWorks,
            refused: affiliates.providerDiscountRefused,
            accountDeleted: sql<boolean>`${affiliates.accountDeletedAt} is not null`,
        })
        .from(affiliates)
        .where(eq(affiliates.id, id));
    return row?.discountId ? { ...row, discountId: row.discountId } : null;
}

/*
 * What the provider answered, written whatever anybody wants by now: whoever wants something else
 * is found again by it. Not where the code became another one meanwhile (a deleted account's): the
 * provider was asked with the old one, and has to be asked again.
 */
export async function discountSaid(state: DiscountState, works: boolean, executor: Executor) {
    await executor
        .update(affiliates)
        .set({ providerDiscountWorks: works, providerDiscountRefused: null })
        .where(and(eq(affiliates.id, state.id), eq(affiliates.code, state.code)));
}

const FIRST_PAUSE_MS = 5 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
/*
 * The provider wouldn't: asked again after a pause that doubles each time, up to a day. Answers
 * whether to say so in the log, which is once a day.
 */
export async function discountRefused(state: DiscountState, executor: Executor, now = Date.now()) {
    const tries = (state.refused?.tries ?? 0) + 1;
    const pause = Math.min(DAY_MS, FIRST_PAUSE_MS * 2 ** Math.min(tries - 1, 10));
    const tell = !state.refused || now - Date.parse(state.refused.toldAt) >= DAY_MS;
    await executor
        .update(affiliates)
        .set({
            providerDiscountRefused: {
                tries,
                nextAt: new Date(now + pause).toISOString(),
                toldAt: tell ? new Date(now).toISOString() : state.refused!.toldAt,
            },
        })
        .where(eq(affiliates.id, state.id));
    return tell;
}

/* An affiliate and everybody below them, as they are now. */
export async function branchIds(id: string) {
    const rows = await db
        .select({ id: affiliates.id })
        .from(affiliates)
        .where(sql`${affiliates.id} in ${branchOf(id)}`);
    return rows.map((row) => row.id);
}

/*
 * Removes the affiliate and what pointed at them: the attributions of the
 * people who signed up through them (their accounts stay; an affiliate
 * attribution carries no reward) and the ledger of their earnings. Those
 * below them come under whoever is above.
 */
export async function deleteAffiliate(id: string, executor: Executor = db, by: ChangedBy = SYSTEM) {
    return executor.transaction(async (tx) => {
        const row = await lockTree(tx, id, true);
        if (!row) return false;
        const change = await changeNow(tx, by);
        await handUp(tx, row, change);
        await tx.delete(referrals).where(eq(referrals.affiliateId, id));
        // Links with them may be out there, though nothing ever came of one.
        await giveUpHandles(tx, id, [row.code, row.slug]);
        await tx.delete(affiliates).where(eq(affiliates.id, id));
        await record(
            tx,
            row,
            change,
            'removed',
            { bps: row.commissionBps, code: row.code, parentId: row.parentId },
            null,
        );
        return true;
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
    // Its tree first, as every change to one takes them.
    if (options.forUpdate) await lockTree(executor as Tx, id, true);
    const query = executor.select().from(affiliates).where(eq(affiliates.id, id));
    const [row] = await (options.forUpdate ? query.for('update') : query);
    return row ?? null;
}

/* The public landing page's affiliate: live ones only. */
export async function getAffiliateBySlug(slug: string) {
    const [row] = await db
        .select()
        .from(affiliates)
        .where(and(eq(affiliates.slug, normalizeSlug(slug)), live));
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
 * Whose a slug or code is now: another affiliate's, held for somebody invited, or a person's own
 * invite code, which `resolveCode` finds first. Everything that gives an affiliate one asks this, with
 * every handle held; `except` leaves out the affiliate being changed, or the invitation answered.
 */
export async function handleHolder(
    handle: string,
    except: { affiliate?: string; invitation?: string } = {},
    executor: Executor = db,
): Promise<'affiliate' | 'invitation' | 'person' | null> {
    if (await findAffiliateByHandle(handle, except.affiliate, executor)) return 'affiliate';
    const [invited] = await executor
        .select({ id: affiliateInvitations.id })
        .from(affiliateInvitations)
        .where(
            and(
                eq(affiliateInvitations.code, normalizeAffiliateCode(handle)),
                sql`${affiliateInvitations.expiresAt} > clock_timestamp()`,
                except.invitation ? ne(affiliateInvitations.id, except.invitation) : undefined,
            ),
        );
    if (invited) return 'invitation';
    const [person] = await executor
        .select({ userId: referralCodes.userId })
        .from(referralCodes)
        .where(eq(referralCodes.code, normalizeReferralCode(handle)));
    return person ? 'person' : null;
}

/*
 * Creators an operator gave an email before its account existed, linked once
 * it does. Done when the links are read, not at sign-up: an account made while
 * the operator's save waits on the provider exists before the row it should
 * link to, and a step at sign-up that failed would never run again. Every
 * account verified its email before it was created, so only the address's
 * owner can take the link. This one is for one account, reading its own page.
 * Never a second place in a tree the account already has one in.
 */
const freeToLink = sql`not exists (
    select 1 from ${affiliates} other
    where other.tree_id = ${affiliates.treeId} and other.ended_at is null and other.id <> ${affiliates.id}
        and (other.user_id = ${users.id} or (other.pending_email = ${affiliates.pendingEmail} and other.user_id is null and other.id < ${affiliates.id}))
)`;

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
                freeToLink,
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
        .where(
            and(
                eq(users.normalizedEmail, affiliates.pendingEmail),
                isNull(affiliates.userId),
                freeToLink,
            ),
        )
        .returning({ id: affiliates.id });
    return rows.length;
}

/* Whose discount it is, or was before they got another; whether their place still stands or not. */
export async function findAffiliateByDiscount(providerDiscountId: string) {
    const [row] = await db
        .select()
        .from(affiliates)
        .where(
            or(
                eq(affiliates.providerDiscountId, providerDiscountId),
                inArray(
                    affiliates.id,
                    db
                        .select({ id: affiliatePastDiscounts.affiliateId })
                        .from(affiliatePastDiscounts)
                        .where(eq(affiliatePastDiscounts.providerDiscountId, providerDiscountId)),
                ),
            ),
        );
    return row ?? null;
}

/* The affiliate a paying customer arrived through, if any, and whether their code works now. */
export async function findAffiliateForCustomer(userId: string) {
    const [row] = await db
        .select({ affiliate: affiliates, live: sql<boolean>`${live}` })
        .from(referrals)
        .innerJoin(affiliates, eq(affiliates.id, referrals.affiliateId))
        .where(and(eq(referrals.referredUserId, userId), eq(referrals.kind, 'affiliate')));
    return row ? { ...row.affiliate, live: row.live } : null;
}

/*
 * Keeps that a customer used an affiliate's code for this order (`affiliate_customers`), whatever it
 * pays and whoever paid it: somebody in the affiliate's own chain earns nobody anything on a later
 * order either. Once: an order delivered again keeps the time it had. An account or an affiliate
 * gone by now leaves nothing to keep.
 *
 * Locks: the account before the affiliate, as an account's deletion takes them (lockForDeletion, then
 * endAffiliatesOf) and as recordEarning does; a removal takes only the affiliate's tree.
 */
export async function rememberCustomer({
    affiliateId,
    userId,
    orderId,
    paidAt,
}: {
    affiliateId: string;
    userId: string;
    orderId: string;
    paidAt?: Date | null;
}) {
    await db.transaction(async (tx) => {
        for (const [table, id] of [
            [users, userId],
            [affiliates, affiliateId],
        ] as const) {
            const there = await tx
                .select({ id: table.id })
                .from(table)
                .where(eq(table.id, id))
                .for('key share');
            if (!there.length) return;
        }
        const orderPaidAt = paidAt ? sql`${paidAt.toISOString()}::timestamptz` : await clockNow(tx);
        await tx
            .insert(affiliateCustomers)
            .values({ orderId, userId, affiliateId, orderPaidAt })
            .onConflictDoNothing();
    });
}

/*
 * The affiliate whose code this customer used last, for an order paid at `paidAt` that says nothing
 * of one: not somebody whose code they used only after it.
 */
export async function findAffiliateByLastCode(userId: string, paidAt: Date | null = null) {
    const [row] = await db
        .select({ affiliate: affiliates })
        .from(affiliateCustomers)
        .innerJoin(affiliates, eq(affiliates.id, affiliateCustomers.affiliateId))
        .where(
            and(
                eq(affiliateCustomers.userId, userId),
                paidAt ? lte(affiliateCustomers.orderPaidAt, paidAt) : undefined,
            ),
        )
        // Of two paid in one moment always the same one.
        .orderBy(desc(affiliateCustomers.orderPaidAt), desc(affiliateCustomers.orderId))
        .limit(1);
    return row?.affiliate ?? null;
}

/*
 * A commission is paid out only once its order can't be refunded any more: this long after the
 * customer paid it (`order_paid_at`; for one from before that was kept, when it was recorded). Hours,
 * so that no time zone's change of clocks makes a day of it longer.
 */
export const COMMISSION_HOLD_DAYS = 30;
const hold = sql.raw(`interval '${COMMISSION_HOLD_DAYS * 24} hours'`);
const readyBy = (at: Date) =>
    sql`${affiliateEarnings.orderPaidAt} <= ${at.toISOString()}::timestamptz - ${hold}`;
/* What counts in a payout made by what was so then: affiliate-due.ts has the sums and the refunds. */
const countsBy = (at: Date) => dueNow(readyBy(at));

/* Now by the database's clock, in whole milliseconds, so that it comes back from a page as it left. */
export async function earningsAsOf(executor: Executor = db) {
    const { rows } = await executor.execute<{ at: string }>(
        sql`select to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
    );
    return new Date(rows[0]!.at);
}

/*
 * By currency, in its smallest unit. `ready` is below zero where more comes off for refunds than there
 * is to pay. `nextReadyAt`: when the first of what waits is ready, unless it waits for a dispute.
 */
export type EarningTotals = Record<
    string,
    { waiting: number; nextReadyAt: Date | null; ready: number; paid: number }
>;
/* `signups`: people who came through them, by signing up or by using their code. */
export type AffiliateStats = { signups: number; orders: number; earnings: EarningTotals };

/* The counts and sums of these affiliates, or of every one, as of one moment. */
export async function affiliatesStats(
    ids: string[] | null,
    asOf: Date,
    executor: Executor = db,
): Promise<(id: string) => AffiliateStats> {
    const stats = new Map<string, AffiliateStats>();
    const of = (id: string) => {
        if (!stats.has(id)) stats.set(id, { signups: 0, orders: 0, earnings: {} });
        return stats.get(id)!;
    };
    for (const [id, { all }] of await broughtIn(ids, asOf, executor)) of(id).signups = all;
    const { depth, orderPaidAt } = affiliateEarnings;
    const now = countsBy(asOf);
    const rows = await executor
        .select({
            id: affiliateEarnings.affiliateId,
            currency: affiliateEarnings.currency,
            // Their own sales: what they earn from a sale further down counts as that one's order.
            orders: sql<number>`(count(*) filter (where ${depth} = 0 and not ${orderGone}))::int`,
            waiting: sql<string>`coalesce(sum(${due}) filter (where not ${now}), 0)`,
            ready: sql<string>`coalesce(sum(${due}) filter (where ${now}), 0)`,
            paid: sql<string>`coalesce(sum(${paidOut}), 0)`,
            next: sql<
                string | null
            >`extract(epoch from min(${orderPaidAt}) filter (where not ${now} and not ${disputed} and ${due} > 0) + ${hold}) * 1000`,
        })
        .from(affiliateEarnings)
        .leftJoin(affiliateOrderRefunds, refundsOfOrder)
        .where(ids ? inArray(affiliateEarnings.affiliateId, ids) : undefined)
        .groupBy(affiliateEarnings.affiliateId, affiliateEarnings.currency)
        // The same order each time, wherever they are listed.
        .orderBy(asc(affiliateEarnings.currency));
    for (const row of rows) {
        const one = of(row.id);
        one.orders += row.orders;
        // Nothing but orders refunded whole.
        if (![row.waiting, row.ready, row.paid].some(Number)) continue;
        one.earnings[row.currency] = {
            waiting: Number(row.waiting),
            nextReadyAt: row.next === null ? null : new Date(Math.ceil(Number(row.next))),
            ready: Number(row.ready),
            paid: Number(row.paid),
        };
    }
    return of;
}

/*
 * These earnings with these sums, and no others: in the order of their ids, as one short text. Each
 * with the payout that took it in last, since the same sum can be due of it again after one.
 */
const inDigest = sql<string>`concat_ws(':', ${affiliateEarnings.id}, ${due}, extract(epoch from coalesce(${affiliateEarnings.settledAt}, ${affiliateEarnings.paidAt})))`;
const digestOf = (all: string[]) => createHash('sha256').update(all.join(',')).digest('hex');
const inPayout = (at: Date) => and(countsBy(at), ne(due, 0));
/*
 * What counts in a payout as of `asOf`, by affiliate, as "Mark as paid" sends it back: each earning
 * and what is due of it, below zero too. Two sets of the same sum are not the same earnings.
 */
export async function readyDigests(
    ids: string[] | null,
    asOf: Date,
    executor: Executor = db,
): Promise<(id: string) => string | null> {
    const rows = await executor
        .select({
            affiliateId: affiliateEarnings.affiliateId,
            all: sql<string[]>`array_agg(${inDigest} order by ${affiliateEarnings.id})`,
        })
        .from(affiliateEarnings)
        .leftJoin(affiliateOrderRefunds, refundsOfOrder)
        .where(and(ids ? inArray(affiliateEarnings.affiliateId, ids) : undefined, inPayout(asOf)))
        .groupBy(affiliateEarnings.affiliateId);
    const digests = new Map(rows.map((row) => [row.affiliateId, digestOf(row.all)]));
    return (id) => digests.get(id) ?? null;
}

export async function affiliateStats(id: string, executor: Executor = db, asOf?: Date) {
    return (await affiliatesStats([id], asOf ?? (await earningsAsOf(executor)), executor))(id);
}

/*
 * Affiliates, removed ones too, the newest first, with what each has as of one moment: read from one
 * view of the tables, so the amounts are those of the earnings the digest names. `beside` is read
 * from the same view.
 */
async function affiliatesAsOf<T = null>(id?: string, beside?: (tx: Executor) => Promise<T>) {
    return db.transaction(
        async (tx) => {
            const asOf = await earningsAsOf(tx);
            const rows = await tx
                .select({
                    row: affiliates,
                    live: sql<boolean>`${live}`,
                    used: inBooks(sql`${affiliates.id}`),
                    accountEmail: users.email,
                })
                .from(affiliates)
                .leftJoin(users, eq(users.id, affiliates.userId))
                .where(id ? eq(affiliates.id, id) : undefined)
                .orderBy(desc(affiliates.createdAt), asc(affiliates.id));
            const ids = id ? [id] : null;
            const statsOf = await affiliatesStats(ids, asOf, tx);
            const digestOf = await readyDigests(ids, asOf, tx);
            return {
                asOf,
                affiliates: rows.map(({ row, ...more }) => ({
                    ...row,
                    ...more,
                    stats: statsOf(row.id),
                    readyDigest: digestOf(row.id),
                })),
                beside: beside ? await beside(tx) : null,
            };
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
    );
}
export const listAffiliates = <T>(beside: (tx: Executor) => Promise<T>) =>
    affiliatesAsOf(undefined, beside);
export const getAffiliateWithStats = async (id: string) =>
    (await affiliatesAsOf(id)).affiliates[0] ?? null;

/*
 * The orders an affiliate earned from, their own sales and those of whoever is below, the last paid
 * first: what each one in the chain has of it by now, and where this one's part stands. One refunded
 * whole stays in the list, at nothing. No customer.
 */
export async function listAffiliateOrders(
    affiliateId: string,
    { offset, limit }: { offset: number; limit: number },
) {
    const asOf = await earningsAsOf();
    const mine = eq(affiliateEarnings.affiliateId, affiliateId);
    const [total] = await db.select({ value: count() }).from(affiliateEarnings).where(mine);
    const rows = await db
        .select({
            earning: affiliateEarnings,
            amount: earned,
            due,
            state: sql<
                'waiting' | 'ready' | 'disputed' | 'paid'
            >`case when ${disputed} then 'disputed' when ${affiliateEarnings.paidAt} is not null then 'paid' when ${readyBy(asOf)} then 'ready' else 'waiting' end`,
            refunded: sql<
                'whole' | 'part' | null
            >`case when ${orderGone} then 'whole' when ${orderPartlyGone} then 'part' end`,
        })
        .from(affiliateEarnings)
        .leftJoin(affiliateOrderRefunds, refundsOfOrder)
        .where(mine)
        .orderBy(desc(affiliateEarnings.orderPaidAt), asc(affiliateEarnings.id))
        .limit(limit)
        .offset(offset);
    const parts = rows.length
        ? await db
              .select({
                  orderId: affiliateEarnings.orderId,
                  affiliateId: affiliateEarnings.affiliateId,
                  name: affiliates.name,
                  rateBps: affiliateEarnings.rateBps,
                  amount: earned,
              })
              .from(affiliateEarnings)
              .leftJoin(affiliateOrderRefunds, refundsOfOrder)
              .innerJoin(affiliates, eq(affiliates.id, affiliateEarnings.affiliateId))
              .where(
                  inArray(
                      affiliateEarnings.orderId,
                      rows.map(({ earning }) => earning.orderId),
                  ),
              )
              .orderBy(asc(affiliateEarnings.depth))
        : [];
    return {
        total: total!.value,
        orders: rows.map(({ earning, amount, due, state, refunded }) => ({
            orderId: earning.orderId,
            currency: earning.currency,
            netAmount: earning.netAmount,
            amount,
            due,
            state,
            refunded,
            orderPaidAt: earning.orderPaidAt,
            readyAt: new Date(earning.orderPaidAt.getTime() + COMMISSION_HOLD_DAYS * DAY_MS),
            paidAt: earning.paidAt,
            settledAt: earning.settledAt,
            parts: parts
                .filter((part) => part.orderId === earning.orderId)
                .map(({ affiliateId, name, rateBps, amount }) => ({
                    affiliateId,
                    name,
                    rateBps,
                    amount,
                })),
        })),
    };
}

/* The record of changes, the last first: of everybody, or of one affiliate. */
export async function listAffiliateChanges({
    affiliateId,
    offset,
    limit,
}: {
    affiliateId?: string;
    offset: number;
    limit: number;
}) {
    const where = affiliateId ? eq(affiliateChanges.affiliateId, affiliateId) : undefined;
    const [total] = await db.select({ value: count() }).from(affiliateChanges).where(where);
    // By the name they have now; a removed one's is the last the record has.
    const nameOf = (id: SQL) => sql<string | null>`coalesce(
        (select a.name from ${affiliates} a where a.id = ${id}),
        (select c.affiliate_name from ${affiliateChanges} c where c.affiliate_id = ${id} order by c.at desc, c.id desc limit 1)
    )`;
    const parentOf = (side: SQLWrapper) => nameOf(sql`(${side} ->> 'parentId')::uuid`);
    const changes = await db
        .select({
            id: affiliateChanges.id,
            affiliateId: affiliateChanges.affiliateId,
            affiliateName: sql<string>`${nameOf(sql`${affiliateChanges.affiliateId}`)}`,
            what: affiliateChanges.what,
            before: affiliateChanges.before,
            after: affiliateChanges.after,
            beforeParentName: parentOf(affiliateChanges.before),
            afterParentName: parentOf(affiliateChanges.after),
            actorRole: affiliateChanges.actorRole,
            actorName: users.name,
            at: affiliateChanges.at,
        })
        .from(affiliateChanges)
        .leftJoin(users, eq(users.id, affiliateChanges.actorUserId))
        .where(where)
        .orderBy(desc(affiliateChanges.at), desc(affiliateChanges.id))
        .limit(limit)
        .offset(offset);
    return { total: total!.value, changes };
}

/* The commission on an order's net amount, in its smallest unit: rounded down. */
export function commissionFor(netAmount: number, commissionBps: number) {
    return Math.floor((netAmount * commissionBps) / 10_000);
}

/* What an order owes whom, as of its payment, where it can only be paid by hand. */
export type OwedByHand = { affiliate: string; amount: number }[];

/* An earning whose affiliate was removed while its order was on the way. */
export class AffiliateGoneError extends Error {
    constructor(readonly owed: OwedByHand) {
        super('The affiliate was removed.');
        this.name = 'AffiliateGoneError';
    }
}

const EARNING_AFFILIATE_KEY = 'affiliate_earnings_affiliate_id_affiliates_id_fkey';

/* The driver's error with this code, within a few causes. */
function driverError(error: unknown, code: string) {
    let at = error;
    for (let depth = 0; depth < 5 && at && typeof at === 'object'; depth++) {
        const found = at as { code?: unknown; constraint?: unknown; cause?: unknown };
        if (found.code === code) return found;
        at = found.cause;
    }
    return null;
}

/* The foreign key an error says was violated; null for anything else. */
function violatedForeignKey(error: unknown) {
    const constraint = driverError(error, '23503')?.constraint;
    return typeof constraint === 'string' ? constraint : null;
}

/*
 * One order's earning, recorded or withdrawn: both take this lock first, so a commission is never
 * recorded after the order was refunded whole (withdrawEarning), however their deliveries race.
 */
const EARNING_LOCK_SPACE = 0x6561726e;
const lockOrder = (tx: Tx, orderId: string) =>
    tx.execute(sql`select pg_advisory_xact_lock(${EARNING_LOCK_SPACE}::int, hashtext(${orderId}))`);

/* An affiliate as an order finds them: the seller first, then whoever is above, up to the top. */
export type ChainLink = {
    id: string;
    userId: string | null;
    commissionBps: number;
    /* Whether orders paid at that moment earned them anything. */
    earns: boolean;
    /* Removed since: known from the record of them alone. */
    removed?: boolean;
};

/*
 * What each one of a chain gets of an order. Everybody's rate is of the whole net amount and is no
 * more than the one above has; each keeps their own commission less that of the one below. Every
 * commission is rounded down on its own and the parts are what lies between two of them, so together
 * they are the top one's commission to the last unit, whatever the amount.
 */
export function splitCommission(netAmount: number, chain: ChainLink[]) {
    let cap = 10_000;
    const rates = [...chain]
        .reverse()
        .map((link) => (cap = Math.min(cap, link.commissionBps)))
        .reverse();
    return chain.map((link, depth) => ({
        ...link,
        depth,
        rateBps: rates[depth]!,
        amount:
            commissionFor(netAmount, rates[depth]!) -
            (depth ? commissionFor(netAmount, rates[depth - 1]!) : 0),
    }));
}

/*
 * The seller and everybody above them, as they stood at `paidAt`: an order reported late is split by
 * the rates and places of when it was paid. What a later change says it was before is what counted;
 * without one, what is there now. Somebody above who was removed since stands where the record of
 * them says, so whoever was above them is still found; their own part is nobody's, as they have no
 * books any more. One statement, so a change saved meanwhile is in all of it or in none.
 */
async function chainOf(tx: Tx, sellerId: string, at: SQL): Promise<ChainLink[]> {
    // The first change after it; a removal says both the rate and the place it ended.
    const was = (what: AffiliateChangeKind) => sql`(
        select c.before from ${affiliateChanges} c
        where c.affiliate_id = one.id and c.what in (${what}, 'removed') and c.at > ${at}
        order by c.at, c.id limit 1
    )`;
    const stood = (id: SQL) => sql`(
        select one.id, a.user_id,
            coalesce((${was('rate')} ->> 'bps')::int, a.commission_bps) as bps,
            a.id is null as removed,
            case when a.id is null then not exists (
                select 1 from ${affiliateChanges} c
                where c.affiliate_id = one.id and c.what = 'earning-ended' and c.at <= ${at}
            ) else a.earning_ended_at is null or a.earning_ended_at > ${at} end as earns,
            case when moved.before is null then a.parent_id else (moved.before ->> 'parentId')::uuid end as parent_id
        from (select ${id} as id) one
            left join ${affiliates} a on a.id = one.id
            left join lateral ${was('place')} moved on true
        where a.id is not null or moved.before is not null
    )`;
    const { rows } = await tx.execute<{
        id: string;
        user_id: string | null;
        bps: number;
        earns: boolean;
        removed: boolean;
    }>(sql`
        with recursive chain as (
            select 0 as depth, s.* from ${stood(sql`${sellerId}::uuid`)} s
            union all
            select chain.depth + 1, s.* from chain
            cross join lateral ${stood(sql`chain.parent_id`)} s
            where chain.depth < 2
        )
        select id, user_id, bps, earns, removed from chain order by depth`);
    return rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        commissionBps: row.bps,
        earns: row.earns,
        removed: row.removed,
    }));
}

/*
 * Commission on one paid order: the seller's part and one for each affiliate above them, written
 * together, once. An order with any row already has its commission, so a replayed webhook or a
 * second attribution path records nothing the second time. Nothing either for an
 * order HushOS refunded whole: withdrawEarning kept it, and a delivery that arrives after (or
 * raced it) finds it under the same lock. Nor for one that somebody in the chain paid themselves,
 * where the seller has somebody above them: that would only make a discount of the commission. It
 * is kept the same way, so it pays nobody after they are linked to no affiliate any more either.
 * An account deleted while the order was on its way leaves the earning with no account, as
 * `on delete set null` leaves every earlier one: commission is owed whether or not the buyer still
 * has an account. The account is held first, before the affiliates, as its deletion takes them.
 *
 * Of a seller removed meanwhile nothing is recorded for anybody: `byHand` says what the order owes
 * whom, for an operator to pay, and it is kept as settled that way, so no later delivery pays for
 * it, whichever affiliate that finds. Said before it is kept: a crash in between says it twice and
 * never not at all. What went back of the order by then is off the amounts, and of one refunded whole
 * nothing is said. Without `byHand`, AffiliateGoneError, and nothing is kept.
 */
export async function recordEarning(
    input: {
        affiliateId: string;
        orderId: string;
        userId: string | null;
        currency: string;
        netAmount: number;
        /* When it was paid, as the provider says; without it, now. */
        paidAt?: Date | null;
    },
    byHand?: (owed: OwedByHand) => void,
): Promise<(typeof affiliateEarnings.$inferSelect)[]> {
    if (input.netAmount <= 0) return [];
    return db.transaction(async (order) => {
        // One moment for every try, and from before any wait, or a removal this waited for would
        // seem to have come first.
        const at = input.paidAt
            ? sql`${input.paidAt.toISOString()}::timestamptz`
            : await clockNow(order);
        // Here to the end, or deleted already: nobody is named then.
        const [account] = input.userId
            ? await order
                  .select({ id: users.id })
                  .from(users)
                  .where(eq(users.id, input.userId))
                  .for('key share')
            : [];
        // Held over every try below, so no other delivery comes in between two of them.
        await lockOrder(order, input.orderId);
        // Refunded before it was delivered, the order says only now whose it was (`hasBooks`).
        const seller = sql`${input.affiliateId}::uuid`;
        const [withdrawn] = await order
            .update(affiliateWithdrawnOrders)
            .set({
                affiliateIds: sql`array_append(array_remove(affiliate_ids, ${seller}), ${seller})`,
            })
            .where(eq(affiliateWithdrawnOrders.orderId, input.orderId))
            .returning({ orderId: affiliateWithdrawnOrders.orderId });
        if (withdrawn) return [];
        const [already] = await order
            .select({ id: affiliateEarnings.id })
            .from(affiliateEarnings)
            .where(eq(affiliateEarnings.orderId, input.orderId))
            .limit(1);
        if (already) return [];
        const userId = account?.id ?? null;
        const write = () =>
            order.transaction(async (tx) => {
                const chain = await chainOf(tx, input.affiliateId, at);
                if (chain.length > 1 && userId && chain.some((link) => link.userId === userId)) {
                    await tx.insert(affiliateWithdrawnOrders).values({
                        orderId: input.orderId,
                        reason: 'own',
                        affiliateIds: chain.map(({ id }) => id),
                    });
                    return [];
                }
                const earning = splitCommission(input.netAmount, chain).filter(
                    (part) => part.earns,
                );
                // The seller, unlike somebody above them, has to be there.
                if (!chain.length || chain[0]!.removed) {
                    const left = await leftOf(
                        input,
                        earning.map(({ amount }) => amount),
                        tx,
                    );
                    const owed = earning.map(({ id }, index) => ({
                        affiliate: id,
                        amount: left.amounts[index]!,
                    }));
                    if (!byHand) throw new AffiliateGoneError(owed);
                    if (!left.gone) byHand(owed);
                    await tx.insert(affiliateWithdrawnOrders).values({
                        orderId: input.orderId,
                        reason: left.gone ? 'refunded' : 'by-hand',
                        affiliateIds: chain.map(({ id }) => id),
                    });
                    return [];
                }
                const parts = earning.filter((part) => !part.removed);
                if (!parts.length) return [];
                const rows = await tx
                    .insert(affiliateEarnings)
                    .values(
                        // The top one first: the order in which a change to the tree takes its rows.
                        [...parts].reverse().map((part) => ({
                            affiliateId: part.id,
                            orderId: input.orderId,
                            depth: part.depth,
                            sellerId: input.affiliateId,
                            userId,
                            currency: input.currency,
                            netAmount: input.netAmount,
                            commissionAmount: part.amount,
                            rateBps: part.rateBps,
                            orderPaidAt: at,
                        })),
                    )
                    .returning();
                return rows.sort((a, b) => a.depth - b.depth);
            });
        for (let turn = 1; ; turn++) {
            try {
                return await write();
            } catch (error) {
                // Told apart by the constraint's name. An affiliate removed meanwhile: the chain is
                // read again, as their removal left it, and it ends there if they were the seller. Each
                // of the three can go once: a fourth refusal is something else, and the order is
                // delivered again.
                if (turn >= 4 || violatedForeignKey(error) !== EARNING_AFFILIATE_KEY) throw error;
            }
        }
    });
}

/*
 * An order HushOS refunds whole (a payment on a plan nothing could be given for): nothing of it earns
 * any more. The commissions on record stay there and come to nothing (affiliate-due.ts), so what was
 * paid out of them comes off each affiliate's next payout. An order without any is kept
 * (affiliate_withdrawn_orders), so no later delivery records one. Every later call changes nothing.
 */
export async function withdrawEarning(orderId: string, byHand?: () => void) {
    await db.transaction(async (tx) => {
        await lockOrder(tx, orderId);
        await noteRefundedWhole(orderId, tx);
        await endByHand(tx, orderId, byHand);
        await tx.insert(affiliateWithdrawnOrders).values({ orderId }).onConflictDoNothing();
    });
}

/*
 * An order whose commission an operator was told to pay by hand was refunded whole: `say` says so,
 * once. Said before it is kept, as recordEarning does, and under the order's lock, so of two that
 * find it at once one says it.
 */
export const byHandRefunded = (orderId: string, say: () => void) =>
    db.transaction(async (tx) => {
        await lockOrder(tx, orderId);
        await endByHand(tx, orderId, say);
    });
async function endByHand(tx: Tx, orderId: string, say?: () => void) {
    const byHand = and(
        eq(affiliateWithdrawnOrders.orderId, orderId),
        eq(affiliateWithdrawnOrders.reason, 'by-hand'),
    );
    if (!say || !(await tx.$count(affiliateWithdrawnOrders, byHand))) return;
    say();
    await tx.update(affiliateWithdrawnOrders).set({ reason: 'refunded' }).where(byHand);
}

export async function listEarnings(affiliateId: string, limit = 100) {
    return db
        .select()
        .from(affiliateEarnings)
        .where(eq(affiliateEarnings.affiliateId, affiliateId))
        .orderBy(desc(affiliateEarnings.createdAt))
        .limit(limit);
}

/* What is due isn't what the operator was shown: another payout, a refund, or a later order. */
export class PayoutChangedError extends Error {
    constructor() {
        super('What is ready to be paid out has changed.');
        this.name = 'PayoutChangedError';
    }
}

/*
 * An operator has paid the affiliate what they were shown as ready: `ready` by currency, as of
 * `asOf`, of the earnings and sums `digest` names. Exactly those are marked, or nothing. The rows are
 * held first and what is due of them is read after, so of two operators at once, or one pressing
 * twice, the second finds them settled and is told, also where an order of the same amount came in
 * late. A refund that isn't on the page is refused where it is seen here, and else comes off the next
 * payout.
 *
 * What comes off for refunds is settled with it. A currency with nothing to pay in all is left as it
 * is, until there is. The record of changes keeps the sum, what came off in it and who it was; each
 * earning the first payout it was part of, and when the last one took it in.
 */
export async function markEarningsPaid(
    affiliateId: string,
    shown: { asOf: Date; ready: Record<string, number>; digest: string },
    by: ChangedBy,
) {
    return db.transaction(async (tx) => {
        const [affiliate] = await tx
            .select({ id: affiliates.id, name: affiliates.name })
            .from(affiliates)
            .where(eq(affiliates.id, affiliateId));
        if (!affiliate) return null;
        const { id, currency, orderPaidAt, paidAt } = affiliateEarnings;
        const inThis = and(
            inPayout(shown.asOf),
            // A page can't be ahead of the clock.
            dueNow(sql`${orderPaidAt} <= clock_timestamp() - ${hold}`),
        );
        const held = await tx
            .select({ id })
            .from(affiliateEarnings)
            .leftJoin(affiliateOrderRefunds, refundsOfOrder)
            .where(and(eq(affiliateEarnings.affiliateId, affiliateId), inThis))
            .orderBy(asc(id))
            .for('update', { of: affiliateEarnings });
        // As one parameter: a payout can take in more rows than a statement takes parameters.
        const ids = (some: { id: string }[]) => sql.param(some.map((row) => row.id));
        // A statement of its own, which sees what another payout wrote while this one waited for it.
        const rows = await tx
            .select({ id, currency, due, earned, inDigest })
            .from(affiliateEarnings)
            .leftJoin(affiliateOrderRefunds, refundsOfOrder)
            .where(and(sql`${id} = any(${ids(held)}::uuid[])`, inThis))
            .orderBy(asc(id));
        const sumOf = (some: typeof rows) => {
            const sum: Record<string, number> = {};
            for (const row of some) sum[row.currency] = (sum[row.currency] ?? 0) + row.due;
            return sum;
        };
        const paid = Object.fromEntries(Object.entries(sumOf(rows)).filter(([, sum]) => sum > 0));
        const asked = Object.entries(shown.ready).filter(([, amount]) => amount !== 0);
        if (
            !asked.length ||
            digestOf(rows.map((row) => row.inDigest)) !== shown.digest ||
            asked.length !== Object.keys(paid).length ||
            asked.some(([currency, amount]) => paid[currency] !== amount)
        )
            throw new PayoutChangedError();
        const settled = rows.filter((row) => row.currency in paid);
        const back = Object.entries(sumOf(settled.filter((row) => row.due < 0)));
        const off = Object.fromEntries(back.map(([currency, sum]) => [currency, -sum]));
        const change = await changeNow(tx, by);
        const payoutId = await record(tx, affiliate, change, 'paid', null, {
            paid,
            ...(back.length && { off }),
        });
        const { at } = change;
        const first = sql`${paidAt} is null`;
        await tx
            .update(affiliateEarnings)
            .set({
                paidAmount: sql`settled.amount`,
                paidAt: sql`coalesce(${paidAt}, ${at})`,
                payoutId: sql`case when ${first} then ${payoutId}::bigint else ${affiliateEarnings.payoutId} end`,
                settledAt: sql`case when ${first} then null else ${at} end`,
            })
            // What was read above, never a sum worked out again: that is what the operator paid.
            .from(
                sql`unnest(${ids(settled)}::uuid[], ${sql.param(settled.map((row) => row.earned))}::int[]) as settled(id, amount)`,
            )
            .where(eq(id, sql`settled.id`));
        await forgetPaidNames(tx, [affiliateId]);
        return { payoutId, paid };
    });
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
