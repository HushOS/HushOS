import { readSessionToken } from '@hushos/auth/http';
import { getSessionUser } from '@hushos/auth/server';
import { appEnv } from '@hushos/env/app';
import { storageEnv } from '@hushos/env/storage';
import type { BillingSummary } from '@hushos/billing/api';
import { billingEnabled, getSummary, listCatalogue } from '@hushos/billing/server';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { createIsomorphicFn, createServerFn, createServerOnlyFn } from '@tanstack/react-start';
import { useRequest } from 'nitro/context';
import { billingApi } from '@/lib/billing/billing-api';
import { familyPageExists } from '@/lib/billing/family-page.server';
import { quoteWithin } from '@/lib/billing/home-quote';
import type { LocaleHint } from '@/lib/billing/currency';

/* The public plan catalogue, for pages rendered before the browser can ask the API. */
export const getCatalogueServerFn = createServerFn().handler(() => listCatalogue());

/*
 * The catalogue and the signed-in person's subscription, read directly on the
 * server during SSR and through the API in the browser, so a page's first paint
 * already knows which plan is current.
 */
export const readCatalogue = createIsomorphicFn()
    .server(() => listCatalogue())
    .client(() => billingApi.catalogue());

const signedOut: BillingSummary = {
    enabled: false,
    hasCustomer: false,
    subscription: null,
    intendedPlan: null,
    intendedFamily: null,
    family: null,
};
const readBillingSummary = createIsomorphicFn()
    .server(async () => {
        const user = await getSessionUser(readSessionToken(useRequest()));
        return user ? getSummary(user) : signedOut;
    })
    .client(() => billingApi.summary());

export const catalogueQueryOptions = queryOptions({
    queryKey: ['billing', 'catalogue'],
    queryFn: () => readCatalogue(),
    staleTime: 5 * 60_000,
    retry: false,
});

export const billingQueryOptions = queryOptions({
    queryKey: ['billing', 'summary'],
    queryFn: () => readBillingSummary(),
    staleTime: 30_000,
    retry: false,
});

/* Whether this instance sells plans, for the server's own files (the sitemap). Pages have it from `siteFacts`. */
export const readBillingEnabled = createServerOnlyFn(() => billingEnabled());

/*
 * Where the visitor is, as far as the request says: the country a geolocating
 * proxy reports in the configured header, and the browser's language preference.
 * Always answered by the server, since only it sees the country header; the
 * browser calls it once on a client-side navigation to the pricing page, and a
 * page rendered on the server dehydrates it with the document.
 */
export const getLocaleHintServerFn = createServerFn().handler((): LocaleHint => {
    const headers = useRequest().headers;
    const header = appEnv.TRUSTED_COUNTRY_HEADER;
    return {
        country: header ? headers.get(header) : null,
        acceptLanguage: headers.get('accept-language'),
        trusted: Boolean(header),
    };
});

export const localeHintQueryOptions = queryOptions({
    queryKey: ['locale', 'hint'],
    queryFn: () => getLocaleHintServerFn(),
    staleTime: Infinity,
    gcTime: Infinity,
});

/*
 * The catalogue for a page that can do without it. On the server it is read directly, not through
 * the query cache: a query still pending at the deadline would be dehydrated, and the server would
 * wait on it before finishing the page. In the browser the cache is reused, so coming back from
 * /pricing asks for nothing again.
 */
const catalogueForQuote = createIsomorphicFn()
    .server((_queryClient: QueryClient) => readCatalogue())
    .client((queryClient: QueryClient) => queryClient.ensureQueryData(catalogueQueryOptions));

/* The visitor's locale for the quote, kept out of the query cache on the server for the same reason. */
const hintForQuote = createIsomorphicFn()
    .server((_queryClient: QueryClient) => getLocaleHintServerFn())
    .client((queryClient: QueryClient) => queryClient.ensureQueryData(localeHintQueryOptions));

/* How long prices may take before they are left out; the rest of the page never waits longer. */
const PRICE_WAIT_MS = 1_500;

export const quoteStartingPrice = (queryClient: QueryClient) =>
    quoteWithin(
        {
            catalogue: () => catalogueForQuote(queryClient),
            hint: () => hintForQuote(queryClient),
        },
        PRICE_WAIT_MS,
    );

/* Whether the family comparison page exists here, for the server's own files (the sitemap, llms.txt). */
export const readFamiliesSold = createServerOnlyFn(() => familyPageExists());

/* The largest file this server takes (DRIVE_MAX_FILE_BYTES), as bytes in a string, for the pricing page. */
const getMaxFileServerFn = createServerFn().handler(() =>
    storageEnv.DRIVE_MAX_FILE_BYTES.toString(),
);
const readMaxFile = createIsomorphicFn()
    .server(() => storageEnv.DRIVE_MAX_FILE_BYTES.toString())
    .client(() => getMaxFileServerFn());

export const maxFileQueryOptions = queryOptions({
    queryKey: ['drive', 'max-file'],
    queryFn: () => readMaxFile(),
    staleTime: Infinity,
    gcTime: Infinity,
});
