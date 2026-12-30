import type {
    DiscountTerms,
    OfferLanding,
    ReferralLanding,
    SignupInviteAnswer,
} from '@hushos/billing/api';
import { getOfferLanding, getReferralLanding, getSignupInvite } from '@hushos/billing/growth';
import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { formatMoney } from '@/lib/platform/format';
import { growthApi } from '@/lib/billing/growth-api';

/*
 * Referrals and affiliates in the web app: the signed-in person's invite page
 * and the operator's affiliate list through the API; the two public landing
 * pages through server functions, since they render before the browser can ask.
 */

export const referralsQueryOptions = queryOptions({
    queryKey: ['growth', 'referrals'],
    queryFn: () => growthApi.referrals(),
    staleTime: 30_000,
    retry: false,
});

export const affiliatesQueryOptions = queryOptions({
    queryKey: ['growth', 'affiliates'],
    queryFn: () => growthApi.listAffiliates(),
    staleTime: 10_000,
    retry: false,
});

/* What is on record of them, a page at a time: under the list's key, so read again whenever it is. */
export const affiliateOrdersQueryOptions = (id: string, offset: number) =>
    queryOptions({
        queryKey: [...affiliatesQueryOptions.queryKey, 'orders', id, offset],
        queryFn: () => growthApi.affiliateOrders(id, offset),
        staleTime: 10_000,
        retry: false,
    });
export const affiliateChangesQueryOptions = (affiliate: string | undefined, offset: number) =>
    queryOptions({
        queryKey: [...affiliatesQueryOptions.queryKey, 'changes', affiliate ?? 'all', offset],
        queryFn: () => growthApi.affiliateChanges({ affiliate, offset }),
        staleTime: 10_000,
        retry: false,
    });

/* A short identifier under a key; validators sit in the shared bundle, so no schema library here. */
function word<K extends string>(key: K) {
    return (input: unknown): Record<K, string> => {
        const value =
            typeof input === 'object' && input !== null
                ? (input as Record<string, unknown>)[key]
                : undefined;
        if (typeof value !== 'string' || value.length < 1 || value.length > 64) {
            throw Object.assign(new Error(`Expected a ${key}.`), { status: 400 });
        }
        return { [key]: value } as Record<K, string>;
    };
}

export const getReferralLandingServerFn = createServerFn()
    .validator(word('code'))
    .handler(({ data }): Promise<ReferralLanding | null> => getReferralLanding(data.code));

export const getOfferLandingServerFn = createServerFn()
    .validator(word('slug'))
    .handler(async ({ data }): Promise<OfferLanding | null> => {
        // Who is asking, for the limit on looking up unknown codes at Polar (server-only imports).
        const { getRequest } = await import('@tanstack/react-start/server');
        const { requestAddress } = await import('@/lib/api/shared.server');
        return getOfferLanding(data.slug, requestAddress(getRequest()));
    });

/* What a code at sign-up stands for, for the plan picked if one was, under the same limit. */
export const getSignupInviteServerFn = createServerFn()
    .validator((input: { code: string; plan?: string }) => ({
        ...word('code')(input),
        ...(input.plan === undefined ? {} : word('plan')(input)),
    }))
    .handler(async ({ data }): Promise<SignupInviteAnswer> => {
        const { getRequest } = await import('@tanstack/react-start/server');
        const { requestAddress } = await import('@/lib/api/shared.server');
        return getSignupInvite(data.code, requestAddress(getRequest()), data.plan);
    });

/* "20%" or "$5.00": the size of a discount, for a headline. */
export function discountAmount(input: DiscountTerms | { percentOff: number }) {
    return 'type' in input && input.type === 'fixed'
        ? formatMoney(input.amount, input.currency)
        : `${input.percentOff}%`;
}

/* An offer's ticket word, in the dot font: "20%", or "OFF" for a fixed amount, whose currency sign the font lacks. */
export function ticketWord(terms: DiscountTerms) {
    return terms.type === 'percentage' ? `${terms.percentOff}%` : 'OFF';
}

/* A discount's shape in words: "20% off your first 3 months", or "their", said to the person whose code it is. */
export function describeDiscount(
    input:
        | DiscountTerms
        | {
              percentOff: number;
              duration: 'once' | 'forever' | 'repeating';
              durationMonths: number | null;
          },
    whose: 'your' | 'their' = 'your',
) {
    const what = `${discountAmount(input)} off`;
    if (input.duration === 'forever')
        return `${what}, for as long as ${whose === 'your' ? 'you' : 'they'} stay`;
    if (input.duration === 'once') return `${what} ${whose} first payment`;
    const months = input.durationMonths ?? 1;
    return `${what} ${whose} first ${months === 1 ? 'month' : `${months} months`}`;
}

/* Commission in words, from basis points. */
export function describeCommission(bps: number) {
    return `${(bps / 100).toLocaleString('en-GB', { maximumFractionDigits: 2 })}%`;
}

/* A price after the offer, or null for a fixed amount in another currency, which only the checkout can convert. */
export function discounted(amount: number, currency: string, terms: DiscountTerms) {
    if (terms.type === 'percentage')
        return Math.max(0, Math.round(amount * (1 - terms.percentOff / 100)));
    return terms.currency === currency ? Math.max(0, amount - terms.amount) : null;
}
