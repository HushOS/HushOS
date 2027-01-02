import { type QueryClient, queryOptions, useQuery } from '@tanstack/react-query';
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

/* A question from before the yes: its answer may come after it, and would stand for good. */
const dropEarlierAnswer = (client: QueryClient) =>
    client.cancelQueries({ queryKey: isAffiliateQueryOptions.queryKey });

/* An invitation said yes to: there is such a page from now on, and it is read anew. */
export async function nowAnAffiliate(client: QueryClient) {
    await dropEarlierAnswer(client);
    client.setQueryData(isAffiliateQueryOptions.queryKey, { affiliate: true });
    client.removeQueries({ queryKey: ownAffiliateQueryOptions.queryKey });
}
/* A yes that got no answer: whether it was made is asked again. */
export async function askIfAffiliate(client: QueryClient) {
    await dropEarlierAnswer(client);
    await client.invalidateQueries({ queryKey: isAffiliateQueryOptions.queryKey });
}

/*
 * A lock takes what the affiliates' pages and Invite friends had read, whichever page is open: every
 * query under `growth`. Only whether there is such a page stays, for the sidebar.
 */
export const forgetAffiliates = (client: QueryClient) =>
    client.removeQueries({
        queryKey: ['growth'],
        predicate: ({ queryKey }) => queryKey[1] !== isAffiliateQueryOptions.queryKey[1],
    });
