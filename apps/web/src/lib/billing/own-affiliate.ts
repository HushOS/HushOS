import { queryOptions, useQuery } from '@tanstack/react-query';
import { growthApi } from '@/lib/billing/growth-api';
import { useBillingEnabled } from '@/lib/billing/queries';

/* What an affiliate's own page reads, and whether there is one to go to. */

export const ownAffiliateQueryOptions = queryOptions({
    queryKey: ['growth', 'own-affiliate'],
    queryFn: () => growthApi.ownAffiliate(),
    staleTime: 10_000,
    retry: false,
});

const isAffiliateQueryOptions = queryOptions({
    queryKey: ['growth', 'is-affiliate'],
    queryFn: () => growthApi.isAffiliate(),
    // Asked for everybody signed in, for a line in a menu.
    staleTime: 5 * 60_000,
    retry: false,
});
/* Whether the account has that page: nobody else is offered it. */
export function useIsAffiliate() {
    const sells = useBillingEnabled();
    return useQuery({ ...isAffiliateQueryOptions, enabled: sells }).data?.affiliate === true;
}
