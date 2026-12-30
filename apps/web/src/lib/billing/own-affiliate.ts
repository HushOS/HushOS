import { queryOptions, useQuery } from '@tanstack/react-query';
import { growthApi } from '@/lib/billing/growth-api';
import { goesWhenRefused } from '@/lib/platform/no-answer';

/* What an affiliate's own page reads, and whether there is one to go to. */

export const ownAffiliateQueryOptions = queryOptions({
    queryKey: ['growth', 'own-affiliate'],
    queryFn: () => growthApi.ownAffiliate(),
    staleTime: 10_000,
    // Whoever is no affiliate any more is shown nothing of it again.
    ...goesWhenRefused,
});

const isAffiliateQueryOptions = queryOptions({
    queryKey: ['growth', 'is-affiliate'],
    queryFn: () => growthApi.isAffiliate(),
    // Asked for everybody signed in, for a line in a menu: once.
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
});
/* Whether the account has that page, also where no plans are sold: nobody else is offered it. */
export const useIsAffiliate = () => useQuery(isAffiliateQueryOptions).data?.affiliate === true;
