import { growthRepository } from '@hushos/db';
import { appEnv } from '@hushos/env/app';
import type {
    AffiliateInput,
    AffiliateView,
    OfferLanding,
    OwnAffiliateView,
    ReferralLanding,
    ReferralSummary,
    SignupInviteAnswer,
} from './api';
import {
    BillingError,
    billingEnabled,
    createProviderDiscount,
    deleteProviderDiscount,
    askProviderDiscount,
    coversProduct,
    findProviderDiscount,
    listCatalogue,
    updateProviderDiscount,
} from './server';

/*
 * Referrals and affiliates, above the repository: what a new account triggers,
 * what a person's Referrals page shows, what a landing page shows, and what an
 * operator does with an affiliate. Money never moves here: referrals pay in
 * storage, and affiliate commissions are recorded for an operator to settle.
 */

export function referralSettings() {
    return {
        bonusBytes: appEnv.REFERRAL_BONUS_BYTES,
        signupCapBytes: appEnv.REFERRAL_SIGNUP_CAP_BYTES,
        paidBonusBytes: appEnv.REFERRAL_PAID_BONUS_BYTES,
        paidCapBytes: appEnv.REFERRAL_PAID_CAP_BYTES,
    };
}

const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const CODE = /^[A-Z0-9]{3,32}$/;

/*
 * A new account arrived with a code: attribute it, and for an invite between
 * people, grant both sides their storage. Never throws into registration; an
 * attribution that fails is an attribution that did not happen.
 */
export async function attributeNewAccount(userId: string, code: string | undefined) {
    if (!code) return;
    const referral = await growthRepository.attributeSignup({ userId, code });
    if (!referral || referral.kind !== 'user') return;
    const { bonusBytes, signupCapBytes } = referralSettings();
    await growthRepository.grantReferralRewards({
        referralId: referral.id,
        bonusBytes,
        signupCapBytes,
    });
}

/* Someone paid for a plan: if a person invited them, that person earns the paid bonus, once. */
export async function rewardPaidReferral(userId: string) {
    const settings = referralSettings();
    if (settings.paidBonusBytes <= 0n) return false;
    return growthRepository.grantPaidReferralReward({
        referredUserId: userId,
        bonusBytes: settings.paidBonusBytes,
        paidCapBytes: settings.paidCapBytes,
    });
}

function affiliateUrl(slug: string) {
    return `${appEnv.APP_ORIGIN}/go/${slug}`;
}

async function view(row: Awaited<ReturnType<typeof growthRepository.getAffiliate>>) {
    if (!row) throw new BillingError('That affiliate does not exist.', 404);
    const stats = await growthRepository.affiliateStats(row.id);
    return {
        id: row.id,
        name: row.name,
        slug: row.slug,
        code: row.code,
        url: affiliateUrl(row.slug),
        percentOff: row.percentOff,
        duration: row.duration,
        durationMonths: row.durationMonths,
        commissionBps: row.commissionBps,
        active: row.active,
        userId: row.userId,
        pendingEmail: row.pendingEmail,
        notes: row.notes,
        providerDiscountId: row.providerDiscountId,
        createdAt: row.createdAt.toISOString(),
        stats,
    } satisfies AffiliateView;
}

/* What a creator's own page shows, field by field: nothing the operator keeps for themselves. */
async function ownView(
    row: Awaited<ReturnType<typeof growthRepository.listAffiliatesForUser>>[number],
) {
    return {
        id: row.id,
        name: row.name,
        code: row.code,
        url: affiliateUrl(row.slug),
        percentOff: row.percentOff,
        duration: row.duration,
        durationMonths: row.durationMonths,
        commissionBps: row.commissionBps,
        active: row.active,
        hasDiscount: row.providerDiscountId !== null,
        stats: await growthRepository.affiliateStats(row.id),
    } satisfies OwnAffiliateView;
}

export async function getReferralSummary(userId: string): Promise<ReferralSummary> {
    const settings = referralSettings();
    const summary = await growthRepository.getReferralSummary(userId);
    // A creator enrolled under this account's email before it existed becomes its own here.
    await growthRepository.linkPendingAffiliates(userId);
    const affiliates = await growthRepository.listAffiliatesForUser(userId);
    return {
        code: summary.code,
        url: `${appEnv.APP_ORIGIN}/r/${summary.code}`,
        joined: summary.joined,
        signup: {
            count: summary.signup.count,
            bytes: summary.signup.bytes.toString(),
            bonusBytes: settings.bonusBytes.toString(),
            capBytes: settings.signupCapBytes.toString(),
        },
        paid: {
            count: summary.paid.count,
            bytes: summary.paid.bytes.toString(),
            bonusBytes: settings.paidBonusBytes.toString(),
            capBytes: settings.paidCapBytes.toString(),
        },
        affiliates: await Promise.all(affiliates.map(ownView)),
    };
}

/* The invite page: who is inviting, and what both sides get. Nothing else about the inviter. */
export async function getReferralLanding(code: string): Promise<ReferralLanding | null> {
    const resolved = await growthRepository.resolveCode(code);
    if (resolved?.kind !== 'user') return null;
    return {
        inviter: resolved.name,
        bonusBytes: referralSettings().bonusBytes.toString(),
        paidBonusBytes: referralSettings().paidBonusBytes.toString(),
        freeBytes: appEnv.INITIAL_STORAGE_QUOTA_BYTES.toString(),
    };
}

/* The affiliate's page: the offer and the catalogue, priced before the discount. */
/*
 * The page behind /go/<slug>: a creator's, by their slug or their code, or a
 * discount the operator made at Polar and shared by its code. A person's own
 * invite code is not an offer and has its own page.
 */
const OFFER = /^[A-Za-z0-9_-]{1,64}$/;

/*
 * A live creator's offer, by their slug or code, from the database alone: what
 * the offer's social card shows. It never asks Polar, so a crawler or anyone
 * guessing codes at /og/go-<code>.jpg cannot spend the organisation's Polar quota.
 */
export async function getAffiliateOffer(
    slug: string,
): Promise<Pick<OfferLanding, 'name' | 'code' | 'terms'> | null> {
    if (!OFFER.test(slug)) return null;
    const bySlug = await growthRepository.getAffiliateBySlug(slug);
    const resolved = bySlug ? null : await growthRepository.resolveCode(slug);
    const affiliate = bySlug ?? (resolved?.kind === 'affiliate' ? resolved.affiliate : null);
    if (!affiliate?.active) return null;
    return { name: affiliate.name, code: affiliate.code, terms: affiliateTerms(affiliate) };
}

/* None for a creator enrolled without billing: with no discount at Polar, checkout has nothing to apply. */
function affiliateTerms(affiliate: {
    providerDiscountId: string | null;
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths: number | null;
}): OfferLanding['terms'] {
    if (!affiliate.providerDiscountId) return null;
    return {
        type: 'percentage',
        percentOff: affiliate.percentOff,
        duration: affiliate.duration,
        durationMonths: affiliate.durationMonths,
    };
}

/*
 * What stands behind /go/<slug>, or that Polar didn't answer. `caller` names who is asking (their
 * address) for the limit on looking up unknown codes at Polar; past it this throws the 429.
 */
async function findOffer(
    slug: string,
    caller: string,
): Promise<Omit<OfferLanding, 'catalogue'> | null | 'unreachable'> {
    if (!OFFER.test(slug)) return null;
    const bySlug = await growthRepository.getAffiliateBySlug(slug);
    const resolved = bySlug ? null : await growthRepository.resolveCode(slug);
    const affiliate = bySlug ?? (resolved?.kind === 'affiliate' ? resolved.affiliate : null);
    if (affiliate && affiliate.active)
        return {
            kind: 'affiliate',
            name: affiliate.name,
            code: affiliate.code,
            terms: affiliateTerms(affiliate),
            endsAt: null,
            productIds: [],
        };
    if (affiliate || resolved) return null;
    // A paused creator's slug and code are theirs still: no page, not the provider's code either.
    if (await growthRepository.findAffiliateByHandle(slug)) return null;
    const discount = await askProviderDiscount(slug, `address:${caller}`);
    if (!discount || discount === 'unreachable') return discount;
    const { name, code, terms, endsAt, productIds } = discount;
    return { kind: 'code', name, code, terms, endsAt, productIds };
}

const askedTooOften = (error: unknown) => error instanceof BillingError && error.status === 429;

/* The public offer page: past the limit, or while Polar doesn't answer, it is simply missing. */
export async function getOfferLanding(slug: string, caller: string): Promise<OfferLanding | null> {
    const offer = await findOffer(slug, caller).catch((error: unknown) => {
        if (askedTooOften(error)) return null;
        throw error;
    });
    if (!offer || offer === 'unreachable') return null;
    return { ...offer, catalogue: await listCatalogue() };
}

/*
 * What a code typed at sign-up, or brought there by a link, stands for. Of an inviter only what
 * their invite page shows. The limit on unknown codes is the offer page's, `caller` as there.
 * `plan`: the one picked on Pricing, so an offer is promised only where checkout gives it.
 */
export async function getSignupInvite(
    code: string,
    caller: string,
    plan?: string,
): Promise<SignupInviteAnswer> {
    const resolved = await growthRepository.resolveCode(code);
    if (resolved?.kind === 'user') {
        // The rule that grants it, asked now: what the line promises is what signing up gives.
        const gives = await growthRepository.signupRewardsOf(resolved.userId, referralSettings());
        return {
            kind: 'friend',
            code: resolved.code,
            inviter: resolved.name,
            bonusBytes: gives.referred.toString(),
            both: gives.referrer > 0n,
        };
    }
    try {
        const offer = await findOffer(code, caller);
        if (!offer) return 'unknown';
        if (offer === 'unreachable') return 'busy';
        const coversPlan = coversProduct(offer.productIds, plan);
        return {
            kind: 'offer',
            code: offer.code,
            name: offer.name,
            terms: coversPlan ? offer.terms : null,
            coversPlan,
        };
    } catch (error) {
        if (askedTooOften(error)) return 'busy';
        throw error;
    }
}

/* A signed-in visitor on an offer page: the code is kept for their next checkout. */
export async function rememberCoupon(userId: string, code: string) {
    const resolved = await growthRepository.resolveCode(code);
    if (resolved?.kind === 'affiliate' && resolved.affiliate.providerDiscountId) {
        await growthRepository.rememberCoupon(userId, resolved.affiliate.code);
        return { code: resolved.affiliate.code };
    }
    // A creator's code stays theirs while paused: it is not valid, and not the provider's either.
    const discount =
        resolved || (await growthRepository.findAffiliateByHandle(code))
            ? null
            : await findProviderDiscount(code, `user:${userId}`);
    if (!discount) throw new BillingError('That code is not valid.', 404);
    await growthRepository.rememberCoupon(userId, discount.code);
    return { code: discount.code };
}

export async function listAffiliates() {
    // Pending emails whose accounts now exist are linked before the operator sees them.
    await growthRepository.linkAllPendingAffiliates();
    const rows = await growthRepository.listAffiliates();
    return rows.map((row) => ({
        id: row.id,
        name: row.name,
        slug: row.slug,
        code: row.code,
        url: affiliateUrl(row.slug),
        percentOff: row.percentOff,
        duration: row.duration,
        durationMonths: row.durationMonths,
        commissionBps: row.commissionBps,
        active: row.active,
        userId: row.userId,
        pendingEmail: row.pendingEmail,
        notes: row.notes,
        providerDiscountId: row.providerDiscountId,
        createdAt: row.createdAt.toISOString(),
        stats: row.stats,
    })) satisfies AffiliateView[];
}

/*
 * The creator's account, from the email an operator gave: linked now when an
 * account has it, else kept as pending and linked when that account signs up.
 * The caller has checked the address's form (the API uses the auth rule).
 */
async function accountForEmail(
    email: string | null | undefined,
    executor?: growthRepository.Executor,
) {
    const normalized = email?.trim().toLowerCase();
    if (!normalized) return { userId: null, pendingEmail: null };
    const userId = await growthRepository.findUserIdByEmail(normalized, executor);
    return userId ? { userId, pendingEmail: null } : { userId: null, pendingEmail: normalized };
}

function validate(input: AffiliateInput) {
    const slug = growthRepository.normalizeSlug(input.slug);
    const code = growthRepository.normalizeAffiliateCode(input.code);
    const name = input.name.trim();
    if (!name || name.length > 100) throw new BillingError('Give the affiliate a name.');
    if (!SLUG.test(slug))
        throw new BillingError('A slug is lower-case letters, digits and dashes, up to 40.');
    if (!CODE.test(code)) throw new BillingError('A code is 3 to 32 letters and digits.');
    if (!Number.isInteger(input.percentOff) || input.percentOff < 1 || input.percentOff > 100)
        throw new BillingError('The discount is a whole percentage from 1 to 100.');
    if (
        !Number.isInteger(input.commissionBps) ||
        input.commissionBps < 0 ||
        input.commissionBps > 10_000
    )
        throw new BillingError('The commission is a whole number of basis points, up to 10000.');
    const durationMonths = input.duration === 'repeating' ? (input.durationMonths ?? null) : null;
    if (
        input.duration === 'repeating' &&
        (!durationMonths ||
            !Number.isInteger(durationMonths) ||
            durationMonths < 1 ||
            durationMonths > 36)
    )
        throw new BillingError('A repeating discount lasts 1 to 36 months.');
    return { name, slug, code, durationMonths };
}

/*
 * An operator enrols a creator. The discount is created at the provider first,
 * so a code that the provider refuses (already taken there) never becomes an
 * affiliate that cannot be applied at checkout.
 */
export async function createAffiliate(input: AffiliateInput, by?: growthRepository.ChangedBy) {
    const { name, slug, code, durationMonths } = validate(input);
    const adding = growthRepository.withHandlesHeld(async (tx) => {
        // Before the provider: a refused handle must not leave a discount behind at Polar.
        await assertHandleFree(slug, undefined, 'slug', tx);
        await assertHandleFree(code, undefined, 'code', tx);
        const account = await accountForEmail(input.userEmail, tx);
        const providerDiscountId = await createProviderDiscount({
            name: `${name} (${code})`,
            code,
            percentOff: input.percentOff,
            duration: input.duration,
            durationMonths,
        });
        return growthRepository.createAffiliate(
            {
                name,
                slug,
                code,
                percentOff: input.percentOff,
                duration: input.duration,
                durationMonths,
                commissionBps: input.commissionBps,
                ...account,
                notes: input.notes?.trim() || null,
                providerDiscountId,
            },
            by,
            tx,
        );
    });
    return view(await explained(adding));
}

/*
 * A slug or code is one handle: the offer page resolves either, so neither may
 * be another affiliate's slug or code. `except` is the affiliate being edited,
 * whose own handles are free to it. The admin form asks this as the operator
 * types; saving asks again, and that answer is the one that counts.
 */
export async function isHandleFree(handle: string, except?: string) {
    return handleFree(handle, except);
}

/* The same rule, inside the affiliate's lock: through its transaction. */
async function handleFree(
    handle: string,
    except: string | undefined,
    executor?: growthRepository.Executor,
) {
    return !(await growthRepository.findAffiliateByHandle(handle, except, executor));
}

async function assertHandleFree(
    handle: string,
    except: string | undefined,
    what: 'slug' | 'code',
    executor?: growthRepository.Executor,
) {
    if (!(await handleFree(handle, except, executor)))
        throw new BillingError(`That ${what} belongs to another affiliate.`);
}

/* What the enrolment form sets about the offer; a patch naming none of them leaves them alone. */
const TERMS = [
    'name',
    'slug',
    'code',
    'percentOff',
    'duration',
    'durationMonths',
    'commissionBps',
] as const satisfies readonly (keyof AffiliateInput)[];

/*
 * Edits an affiliate. Everything the enrolment form set can change; the code
 * and the discount's terms are saved only once the provider took them, so the row never
 * promises what a checkout will not apply. The slug is this site's alone.
 */
export async function updateAffiliate(
    id: string,
    patch: Partial<AffiliateInput> & { active?: boolean },
    by?: growthRepository.ChangedBy,
) {
    // Pause, unlink and notes name no term: they write their own columns only, outside
    // the lock, and cannot put back terms a save changed while they ran.
    if (!TERMS.some((key) => patch[key] !== undefined)) {
        if (!(await growthRepository.getAffiliate(id)))
            throw new BillingError('That affiliate does not exist.', 404);
        const changes = await otherChanges(patch);
        return view(await explained(growthRepository.updateAffiliate(id, changes, undefined, by)));
    }
    // A change of terms holds the affiliate's lock from its read to its write, so the
    // provider and the row end on the same terms whichever of two saves came first.
    const row = await underAffiliateLock(id, async (tx) => {
        const row = await growthRepository.getAffiliate(id, tx);
        if (!row) throw new BillingError('That affiliate does not exist.', 404);
        const merged: AffiliateInput = {
            name: patch.name ?? row.name,
            slug: patch.slug ?? row.slug,
            code: patch.code ?? row.code,
            percentOff: patch.percentOff ?? row.percentOff,
            duration: patch.duration ?? row.duration,
            durationMonths:
                patch.durationMonths !== undefined
                    ? patch.durationMonths
                    : (patch.duration ?? row.duration) === 'repeating'
                      ? row.durationMonths
                      : null,
            commissionBps: patch.commissionBps ?? row.commissionBps,
        };
        const { name, slug, code, durationMonths } = validate(merged);
        if (slug !== row.slug || code !== row.code) await growthRepository.holdHandles(tx);
        if (slug !== row.slug) await assertHandleFree(slug, id, 'slug', tx);
        if (code !== row.code) await assertHandleFree(code, id, 'code', tx);
        const termsChanged =
            name !== row.name ||
            code !== row.code ||
            merged.percentOff !== row.percentOff ||
            merged.duration !== row.duration ||
            durationMonths !== row.durationMonths;
        // The whole term set, as the provider is sent it once the tree's rules and the database's
        // own have let it through; Polar's no undoes it.
        return growthRepository.updateAffiliate(
            id,
            {
                name,
                slug,
                code,
                percentOff: merged.percentOff,
                duration: merged.duration,
                durationMonths,
                commissionBps: merged.commissionBps,
                ...(await otherChanges(patch, tx)),
            },
            tx,
            by,
            async () => {
                if (termsChanged && row.providerDiscountId)
                    await updateProviderDiscount(row.providerDiscountId, {
                        name: `${name} (${code})`,
                        code,
                        percentOff: merged.percentOff,
                        duration: merged.duration,
                        durationMonths,
                    });
            },
        );
    });
    return view(row);
}

/*
 * The affiliate's lock, for a change of terms or a removal. Every read inside
 * goes through `tx`. A lock already held is a plain refusal, at once, to retry.
 */
async function underAffiliateLock<T>(
    id: string,
    run: Parameters<typeof growthRepository.withAffiliateLock<T>>[1],
) {
    return explained(growthRepository.withAffiliateLock(id, run));
}

/* What is in the way of a change to a tree, and what to do about it. */
function ruleWords({ rule, above }: growthRepository.AffiliateRuleError) {
    switch (rule) {
        case 'above-rate':
            return above
                ? `${above.name} gets ${above.commissionBps / 100}%, and nobody below can get more. Raise the rate of ${above.name} first.`
                : 'Nobody can get more than the affiliate above them.';
        case 'already-in-tree':
            return 'That account already has a place in this tree.';
        case 'too-deep':
            return 'Affiliates go three levels deep at most.';
        case 'last-level':
            return 'An affiliate on the third level can’t bring in others.';
        case 'own-branch':
            return 'An affiliate can’t be placed below themselves.';
        case 'gone':
            return 'The affiliate above is no longer there.';
    }
}

/* A change refused by the tree's rules, or by another one under way, in words for whoever asked. */
async function explained<T>(change: Promise<T>) {
    try {
        return await change;
    } catch (error) {
        if (error instanceof growthRepository.AffiliateBusyError)
            throw new BillingError(
                error.handles
                    ? 'Another affiliate is being saved. Try again in a moment.'
                    : 'This affiliate is being changed. Try again in a moment.',
                409,
                { cause: error },
            );
        if (error instanceof growthRepository.AffiliateRuleError)
            throw new BillingError(ruleWords(error), 409, { cause: error });
        throw error;
    }
}

/* The columns a patch sets besides the terms: notes, the account, and whether it is live. */
async function otherChanges(
    patch: Partial<AffiliateInput> & { active?: boolean },
    executor?: growthRepository.Executor,
) {
    const changes: Parameters<typeof growthRepository.updateAffiliate>[1] = {};
    if (patch.notes !== undefined) changes.notes = patch.notes?.trim() || null;
    if (patch.userEmail !== undefined)
        Object.assign(changes, await accountForEmail(patch.userEmail, executor));
    if (patch.active !== undefined) changes.active = patch.active;
    return changes;
}

/*
 * Removes an affiliate: the discount at the provider first, so the code stops
 * applying at checkout even if the row outlives it, then the row, with the
 * attributions and the ledger of what was paid. Commission still owed blocks it.
 */
export async function deleteAffiliate(id: string, by?: growthRepository.ChangedBy) {
    // Under the affiliate's lock: a removal never interleaves with a change of terms.
    return underAffiliateLock(id, async (tx) => {
        // Locked before anything owed is counted: an earning recorded while Polar deletes the
        // discount waits for this removal, then fails where the webhook sees it, rather than
        // being deleted with the affiliate after the count found nothing owed.
        const row = await growthRepository.getAffiliate(id, tx, { forUpdate: true });
        if (!row) throw new BillingError('That affiliate does not exist.', 404);
        const stats = await growthRepository.affiliateStats(id, tx);
        if (Object.values(stats.earnings).some((total) => total.unpaid > 0))
            throw new BillingError(
                'This affiliate is still owed commission. Mark it paid first, or pause them instead.',
                409,
            );
        if (row.providerDiscountId) await deleteProviderDiscount(row.providerDiscountId);
        await growthRepository.deleteAffiliate(id, tx, by);
        return { deleted: true as const };
    });
}

export async function markAffiliatePaid(id: string) {
    if (!(await growthRepository.getAffiliate(id)))
        throw new BillingError('That affiliate does not exist.', 404);
    return { paid: await growthRepository.markEarningsPaid(id) };
}

export { billingEnabled };
