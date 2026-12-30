import { growthRepository } from '@hushos/db';
import { appEnv } from '@hushos/env/app';
import { log, sanitizeFailure } from '@hushos/logging';
import type {
    AffiliateChanges,
    AffiliateInput,
    AffiliateList,
    AffiliateOrders,
    AffiliatePatch,
    AffiliateView,
    EarningTotals,
    NewAffiliate,
    OfferLanding,
    OwnAffiliateView,
    ReferralLanding,
    ReferralSummary,
    ShownReady,
    SignupInviteAnswer,
} from './api';
import {
    BillingError,
    billingEnabled,
    createProviderDiscount,
    deleteProviderDiscount,
    askProviderDiscount,
    coversProduct,
    discountCodeTaken,
    findProviderDiscount,
    listCatalogue,
    offeredDiscount,
    providerDiscountUnused,
    setProviderDiscountWorks,
    updateProviderDiscount,
} from './server';
import { statusOf } from './provider';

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

export function affiliateUrl(slug: string) {
    return `${appEnv.APP_ORIGIN}/go/${slug}`;
}

type WithStats = NonNullable<Awaited<ReturnType<typeof growthRepository.getAffiliateWithStats>>>;

export function earningsView(earnings: growthRepository.EarningTotals): EarningTotals {
    return Object.fromEntries(
        Object.entries(earnings).map(([currency, totals]) => [
            currency,
            { ...totals, nextReadyAt: totals.nextReadyAt?.toISOString() ?? null },
        ]),
    );
}

function viewOf(row: WithStats) {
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
        live: row.live,
        active: row.active,
        parentId: row.parentId,
        level: row.level,
        mayBringIn: row.mayBringIn,
        endedAt: row.endedAt?.toISOString() ?? null,
        earningEndedAt: row.earningEndedAt?.toISOString() ?? null,
        used: row.used,
        accountDeleted: row.accountDeletedAt !== null,
        readyDigest: row.readyDigest,
        codeSettled:
            !billingEnabled() || !row.providerDiscountId || row.providerDiscountWorks === row.live,
        userId: row.userId,
        accountEmail: row.accountEmail,
        pendingEmail: row.pendingEmail,
        notes: row.notes,
        providerDiscountId: row.providerDiscountId,
        createdAt: row.createdAt.toISOString(),
        stats: { ...row.stats, earnings: earningsView(row.stats.earnings) },
    } satisfies AffiliateView;
}

const missing = () => new BillingError('That affiliate does not exist.', 404);

async function view(id: string) {
    const row = await growthRepository.getAffiliateWithStats(id);
    if (!row) throw missing();
    return viewOf(row);
}

/* What a creator's own page shows, field by field: nothing the operator keeps for themselves. */
async function ownView(
    row: Awaited<ReturnType<typeof growthRepository.listAffiliatesForUser>>[number],
) {
    const stats = await growthRepository.affiliateStats(row.id);
    return {
        id: row.id,
        name: row.name,
        code: row.code,
        url: affiliateUrl(row.slug),
        percentOff: row.percentOff,
        duration: row.duration,
        durationMonths: row.durationMonths,
        commissionBps: row.commissionBps,
        live: row.live,
        ended: row.endedAt !== null,
        // As their page has it: what isn't given now isn't for them to promise either.
        hasDiscount: row.live && offeredDiscount(row) !== null,
        stats: { ...stats, earnings: earningsView(stats.earnings) },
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

/*
 * None for a creator enrolled without billing: with no discount at Polar, checkout has nothing to
 * apply. Nor until Polar has said that one resumed works again.
 */
function affiliateTerms(affiliate: {
    providerDiscountId: string | null;
    providerDiscountWorks: boolean | null;
    percentOff: number;
    duration: 'once' | 'forever' | 'repeating';
    durationMonths: number | null;
}): OfferLanding['terms'] {
    if (!offeredDiscount(affiliate)) return null;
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

export async function listAffiliates(): Promise<AffiliateList> {
    // Pending emails whose accounts now exist are linked before the operator sees them.
    await growthRepository.linkAllPendingAffiliates();
    const { asOf, affiliates } = await growthRepository.listAffiliates();
    return { asOf: asOf.toISOString(), affiliates: affiliates.map(viewOf) };
}

const PAGE_SIZE = 50;

export async function listAffiliateOrders(id: string, offset = 0): Promise<AffiliateOrders> {
    if (!(await growthRepository.getAffiliate(id))) throw missing();
    const { total, orders } = await growthRepository.listAffiliateOrders(id, {
        offset,
        limit: PAGE_SIZE,
    });
    return {
        total,
        pageSize: PAGE_SIZE,
        orders: orders.map((order) => ({
            ...order,
            orderPaidAt: order.orderPaidAt.toISOString(),
            readyAt: order.readyAt.toISOString(),
            paidAt: order.paidAt?.toISOString() ?? null,
            settledAt: order.settledAt?.toISOString() ?? null,
        })),
    };
}

/* Who changed what, the last first: of everybody, or of one, who may be gone by now. */
export async function listAffiliateChanges(
    affiliateId?: string,
    offset = 0,
): Promise<AffiliateChanges> {
    const { total, changes } = await growthRepository.listAffiliateChanges({
        affiliateId,
        offset,
        limit: PAGE_SIZE,
    });
    const value = (from: (typeof changes)[number]['before'], parentName: string | null) => {
        if (!from) return null;
        const { parentId, ...rest } = from;
        if (parentId === undefined) return rest;
        return { ...rest, parent: parentId ? { id: parentId, name: parentName } : null };
    };
    return {
        total,
        pageSize: PAGE_SIZE,
        changes: changes.map((change) => ({
            id: change.id,
            affiliateId: change.affiliateId,
            affiliateName: change.affiliateName,
            what: change.what,
            before: value(change.before, change.beforeParentName),
            after: value(change.after, change.afterParentName),
            by: { role: change.actorRole, name: change.actorName },
            at: change.at.toISOString(),
        })),
    };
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
 * An operator enrols a creator, or adds somebody below one, with the discount of whoever is at the
 * top there unless another is named. The rules here speak first, so that nobody they refuse leaves a
 * discount behind at Polar; then Polar, so that a code it refuses never becomes an affiliate who
 * can't be applied at checkout. Its answer is logged before it is saved: if this process ended in
 * between, that line is all that is left to find the discount by.
 */
export async function createAffiliate(input: NewAffiliate, by?: growthRepository.ChangedBy) {
    const row = await withNewDiscount((make) =>
        growthRepository.withHandlesHeld(async (tx) => {
            const offer = await offerOf(input, tx);
            const { name, slug, code, durationMonths: months } = validate({ ...input, ...offer });
            // Before the provider: a refused handle must not leave a discount behind at Polar.
            await assertHandleFree(slug, undefined, 'slug', tx);
            await assertHandleFree(code, undefined, 'code', tx);
            const account = await accountForEmail(input.userEmail, tx);
            const terms = {
                percentOff: offer.percentOff,
                duration: offer.duration,
                durationMonths: months,
            };
            return growthRepository.createAffiliate(
                {
                    name,
                    slug,
                    code,
                    ...terms,
                    commissionBps: input.commissionBps,
                    ...account,
                    notes: input.notes?.trim() || null,
                    providerDiscountId: null,
                    parentId: input.parentId ?? null,
                    mayBringIn: input.mayBringIn ?? false,
                },
                by,
                tx,
                async () => {
                    await assertNotAnOffer({ slug, code });
                    return make({ name: `${name} (${code})`, code, ...terms });
                },
            );
        }),
    );
    return view(row.id);
}

/* A new place and its discount at Polar, made by `add` in its transaction: both of them or neither. */
export async function withNewDiscount<T extends { id: string }>(
    add: (
        make: (discount: Parameters<typeof createProviderDiscount>[0]) => Promise<string | null>,
    ) => Promise<T>,
) {
    let made: string | null = null;
    const adding = add(async (discount) => {
        made = await createProviderDiscount(discount);
        if (made)
            log.info({
                message: 'Discount made at Polar for a new affiliate',
                billing: { discount: made },
            });
        return made;
    });
    const row = await explained(adding).catch(async (error: unknown) => {
        if (made) await dropDiscountOf(made);
        throw error;
    });
    // Below somebody paused, the code Polar just made shouldn't work there either.
    await settleNow([row.id]);
    return row;
}

/*
 * What a new affiliate's code takes off. Below somebody, the percentage and the duration are each the
 * one of whoever is at the top there unless it is given. Months belong to their duration: the top's
 * never go with one that was named, and named ones never go unsaid.
 */
async function offerOf(input: NewAffiliate, tx: growthRepository.Executor) {
    let { percentOff, duration, durationMonths } = input;
    if (percentOff === undefined || duration === undefined) {
        if (!input.parentId)
            throw new BillingError('Say what the code takes off, and for how long.');
        const parent = await growthRepository.getAffiliate(input.parentId, tx);
        const top = parent && (await growthRepository.getAffiliate(parent.treeId!, tx));
        if (!top) throw new growthRepository.AffiliateRuleError('gone');
        percentOff ??= top.percentOff;
        if (duration === undefined) {
            duration = top.duration;
            durationMonths ??= top.durationMonths;
        }
    }
    if (durationMonths && duration !== 'repeating')
        throw new BillingError('A number of months needs a discount that lasts some months.');
    return { percentOff, duration, durationMonths };
}

/*
 * A discount made for an affiliate who couldn't be saved after all. Not where they are there: the
 * save went through and only its answer was lost.
 */
async function dropDiscountOf(discount: string) {
    try {
        if (await growthRepository.findAffiliateByDiscount(discount)) return;
        await deleteProviderDiscount(discount);
    } catch (error) {
        log.error({
            message:
                'A discount made at Polar for an affiliate who wasn’t saved is still there. Delete it at Polar',
            billing: { discount },
            failure: sanitizeFailure(error),
        });
    }
}

/*
 * A slug or code is one handle: the offer page resolves either, so neither may
 * be another affiliate's slug or code. `except` is the affiliate being edited,
 * whose own handles are free to it. The admin form asks this as the operator
 * types; saving asks again, and that answer is the one that counts.
 */
export async function isHandleFree(handle: string, except?: string) {
    return (await growthRepository.handleHolder(handle, { affiliate: except })) === null;
}

/* The same rule, inside the affiliate's lock: through its transaction. */
async function assertHandleFree(
    handle: string,
    except: string | undefined,
    what: 'slug' | 'code',
    executor?: growthRepository.Executor,
) {
    const holder = await growthRepository.handleHolder(handle, { affiliate: except }, executor);
    if (!holder) return;
    const words = {
        affiliate: `That ${what} belongs to another affiliate.`,
        invitation: `That ${what} is held for somebody invited. Take the invitation back first.`,
        person: `That ${what} is somebody’s own invite code.`,
    };
    throw new BillingError(words[holder], 400, {
        cause: new growthRepository.AffiliateRuleError('taken'),
    });
}

/*
 * Nor may a new one be the code of a discount at the provider that isn't the affiliate's `own`:
 * whoever has the handle stands before it on its page and at checkout. Asked for every handle
 * somebody gets, whoever gives it and whether or not they have a discount, once the rules here have
 * let the change through.
 */
export async function assertNotAnOffer(
    handles: { slug?: string; code?: string },
    own: string | null = null,
) {
    const { code } = handles;
    const slug = handles.slug?.toUpperCase() === code ? undefined : handles.slug;
    await Promise.all(
        Object.entries({ code, slug }).map(async ([what, handle]) => {
            if (handle === undefined || !(await discountCodeTaken(handle, own))) return;
            throw new BillingError(`A discount at Polar has that ${what} as its code.`, 409, {
                cause: new growthRepository.AffiliateRuleError('taken'),
            });
        }),
    );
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
    patch: AffiliatePatch,
    by?: growthRepository.ChangedBy,
) {
    await changeAffiliate(id, patch, by);
    if (patch.active !== undefined) await settleBranch(id);
    return view(id);
}

export async function changeAffiliate(
    id: string,
    patch: AffiliatePatch,
    by?: growthRepository.ChangedBy,
) {
    // Pause, unlink and notes name no term: they write their own columns only, outside
    // the lock, and cannot put back terms a save changed while they ran.
    if (!TERMS.some((key) => patch[key] !== undefined)) {
        if (!(await growthRepository.getAffiliate(id))) throw missing();
        const changes = await otherChanges(patch);
        return explained(growthRepository.updateAffiliate(id, changes, undefined, by));
    }
    // A change of terms holds the affiliate's lock from its read to its write, so the
    // provider and the row end on the same terms whichever of two saves came first.
    return underAffiliateLock(id, async (tx) => {
        const row = await growthRepository.getAffiliate(id, tx);
        if (!row) throw missing();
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
        // An operator may give a code to somebody new; whoever is above them only one nobody had.
        if (
            code !== row.code &&
            by?.role === 'above' &&
            (await growthRepository.wasSomebodyElses(code, id, tx))
        )
            throw new growthRepository.AffiliateRuleError('taken');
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
                await assertNotAnOffer(
                    {
                        ...(slug !== row.slug ? { slug } : {}),
                        ...(code !== row.code ? { code } : {}),
                    },
                    row.providerDiscountId,
                );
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
        case 'ended':
            return 'They were removed. Add them again to give them a new code.';
        // Said in their own words to whoever is above (affiliate-own.ts); an operator is refused none.
        case 'not-below':
        case 'lowest-rate':
        case 'no-right':
        case 'operators-choice':
        case 'taken':
            return 'That can’t be changed from here.';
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
        if (error instanceof growthRepository.PayoutChangedError)
            throw new BillingError(
                'What they are owed has changed, so nothing was marked. Check it again.',
                409,
                { cause: error },
            );
        throw error;
    }
}

/* The columns a patch sets besides the terms: notes, the account, a pause, the right to bring in others. */
async function otherChanges(patch: AffiliatePatch, executor?: growthRepository.Executor) {
    const changes: Parameters<typeof growthRepository.updateAffiliate>[1] = {};
    if (patch.notes !== undefined) changes.notes = patch.notes?.trim() || null;
    if (patch.userEmail !== undefined)
        Object.assign(changes, await accountForEmail(patch.userEmail, executor));
    if (patch.active !== undefined) changes.active = patch.active;
    if (patch.mayBringIn !== undefined) changes.mayBringIn = patch.mayBringIn;
    return changes;
}

/* Below another one, or to the top, with everybody below them; each of them may work again, or not. */
export async function moveAffiliate(
    id: string,
    parentId: string | null,
    by: growthRepository.ChangedBy,
) {
    if (!(await explained(growthRepository.moveAffiliate(id, parentId, by)))) throw missing();
    await settleBranch(id);
    return view(id);
}

/*
 * Removes an affiliate. Their place ends first, whatever Polar says: their page and code stop here,
 * and those below come under the one above. Only somebody nothing ever came of is then deleted, with
 * their discount, so the code is free again; anybody else stays in the books, with what they are
 * owed, and goes on earning on customers they brought unless `stopEarning`.
 */
export async function removeAffiliate(
    id: string,
    by: growthRepository.ChangedBy,
    options: { stopEarning?: boolean } = {},
): Promise<{ removed: 'deleted' | 'ended' }> {
    const { clearUp } = await endAffiliate(id, by, options);
    return { removed: await clearUp() };
}

/* The first half of it: the row as it ended, and what is left to do then. */
export async function endAffiliate(
    id: string,
    by: growthRepository.ChangedBy,
    { stopEarning = false }: { stopEarning?: boolean } = {},
) {
    // Whoever was below somebody paused may work again under the one above.
    const branch = await growthRepository.branchIds(id);
    const row = await underAffiliateLock(id, (tx) =>
        growthRepository.endAffiliate(id, by, { stopEarning }, tx),
    );
    if (!row) throw missing();
    const clearUp = async () => {
        const deleted = await deleteUnused(id, by);
        await settleNow(branch);
        return deleted ? 'deleted' : 'ended';
    };
    return { row, clearUp };
}

/*
 * Only where nothing here nor at Polar says that anybody ever used their code: in any doubt they
 * stay, removed, and what comes later still finds them. No row is held while Polar deletes the
 * discount, so an order paid meanwhile is recorded as any other: they are looked at again after, and
 * stay. A Polar that wouldn't leaves them removed.
 */
async function deleteUnused(id: string, by: growthRepository.ChangedBy) {
    try {
        return await growthRepository.withAffiliateLock(id, async (tx) => {
            const row = await growthRepository.getAffiliate(id, tx);
            if (!row || (await growthRepository.hasBooks(id, tx))) return false;
            if (row.providerDiscountId) {
                if (!(await providerDiscountUnused(row.providerDiscountId))) return false;
                await deleteProviderDiscount(row.providerDiscountId);
            }
            await growthRepository.getAffiliate(id, tx, { forUpdate: true });
            if (await growthRepository.hasBooks(id, tx)) return false;
            return growthRepository.deleteAffiliate(id, tx, by);
        });
    } catch (error) {
        if (error instanceof BillingError || error instanceof growthRepository.AffiliateBusyError)
            return false;
        throw error;
    }
}

/* An operator has paid what they were shown as ready: that is marked, or nothing. */
export async function markAffiliatePaid(
    id: string,
    shown: ShownReady,
    by: growthRepository.ChangedBy,
) {
    const marked = await explained(
        growthRepository.markEarningsPaid(id, { ...shown, asOf: new Date(shown.asOf) }, by),
    );
    if (!marked) throw missing();
    return { paid: marked.paid };
}

type Settled = 'ended' | 'resumed' | 'none' | 'busy' | 'refused';

/*
 * Brings an affiliate's discount at Polar in line with their place: its code can be redeemed while
 * the place works, and not while it, or one above, is paused, or once it ended. Whoever changes a
 * place saves that first and then calls this; the worker does for what is left. What Polar is asked
 * is read under the affiliate's lock right before, one at a time over every server, and its answer
 * is written whatever has changed since: the loop then finds the difference and asks again.
 */
export async function settleDiscount(id: string): Promise<Settled> {
    let did: Settled = 'none';
    try {
        // More than once only where somebody changes it meanwhile.
        for (let turn = 0; turn < 5; turn++) {
            if (!(await growthRepository.askForDiscount(id))) return did;
            did = await growthRepository.withAffiliateLock(id, async (tx) => {
                const state = await growthRepository.discountState(id, tx);
                // Whoever had the lock before has the answer already.
                if (!state || state.works !== null) return did;
                return askPolar(state, tx);
            });
            if (did === 'refused') return did;
        }
        return 'busy';
    } catch (error) {
        if (error instanceof growthRepository.AffiliateBusyError) return 'busy';
        throw error;
    }
}

async function askPolar(
    state: growthRepository.DiscountState,
    tx: growthRepository.Executor,
): Promise<Settled> {
    const { discountId, wanted } = state;
    const billing = { affiliate: state.id, discount: discountId };
    let works: boolean | 'gone';
    try {
        works = await setProviderDiscountWorks(
            discountId,
            wanted,
            // A deleted account's: its old name and code are to be read nowhere.
            state.accountDeleted
                ? { name: growthRepository.GONE_AFFILIATE, code: state.code }
                : undefined,
        );
        if (works !== 'gone' && works !== wanted)
            throw new Error('Polar answered with another end date than it was asked for.');
    } catch (error) {
        if (await growthRepository.discountRefused(state, tx))
            log.error({
                message: `${wanted ? 'The code of an affiliate who works again can’t be used at Polar’s checkout yet' : 'The code of an affiliate who was paused or removed can still be typed at Polar’s checkout'}: Polar didn’t change its end date. ${
                    statusOf(error) === 403
                        ? 'The access token needs the discounts:write scope'
                        : 'HushOS asks again; until then, change it at Polar'
                }`,
                billing,
                failure: sanitizeFailure(error),
            });
        return 'refused';
    }
    if (works === 'gone') {
        log.warn({
            message: 'Polar no longer has the discount of an affiliate',
            billing: { ...billing, wanted },
        });
        // Nothing can be redeemed. For one who works again, that is no discount: said on the page,
        // promised nowhere, and renewals still find them by the id they had.
        if (wanted)
            await growthRepository.updateAffiliate(state.id, { providerDiscountId: null }, tx);
        else await growthRepository.discountSaid(state, false, tx);
        return 'none';
    }
    await growthRepository.discountSaid(state, works, tx);
    return works ? 'resumed' : 'ended';
}

/* How long whoever made a change waits for Polar; the worker does the rest. */
const SETTLE_MS = 8_000;

async function settleNow(ids: string[]) {
    if (!billingEnabled()) return;
    const until = Date.now() + SETTLE_MS;
    try {
        for (const id of await growthRepository.unsettledDiscounts({ ids })) {
            if (Date.now() > until || (await settleDiscount(id)) === 'refused') return;
        }
    } catch (error) {
        // The change itself is saved.
        log.warn({
            message: 'The codes of affiliates couldn’t be settled at Polar at once',
            failure: sanitizeFailure(error),
        });
    }
}
export const settleBranch = async (id: string) => settleNow(await growthRepository.branchIds(id));

/* After this many in a row Polar is away, or refuses everything: the next run goes on. */
const REFUSED_IN_A_ROW = 5;

/*
 * The worker's run: every discount that differs from its affiliate's place and is due, and the names
 * of deleted accounts who are owed nothing any more. Counts only.
 */
export async function settleAffiliates(signal?: AbortSignal) {
    const counts = { ended: 0, resumed: 0, none: 0, busy: 0, refused: 0 };
    const namesForgotten = await growthRepository.forgetPaidNames();
    let inARow = 0;
    if (billingEnabled())
        for (const id of await growthRepository.unsettledDiscounts({ due: true })) {
            if (signal?.aborted || inARow >= REFUSED_IN_A_ROW) break;
            const went = await settleDiscount(id);
            counts[went] += 1;
            inARow = went === 'refused' ? inARow + 1 : 0;
        }
    const { none: _, ...said } = counts;
    return { ...said, namesForgotten };
}

export { billingEnabled };
