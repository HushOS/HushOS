import { appEnv } from '@hushos/env/app';
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { createIsomorphicFn, createServerFn } from '@tanstack/react-start';

export const publicOrigin = createIsomorphicFn()
    .server(() => appEnv.APP_ORIGIN)
    .client(() => window.location.origin);

export type Operator = { name: string; jurisdiction: string | null; contact: string | null } | null;
/* Who runs this instance, for the legal pages. Loaders pass it to the document. */
export const readOperator = createIsomorphicFn()
    .server((): Operator =>
        appEnv.OPERATOR_NAME
            ? {
                  name: appEnv.OPERATOR_NAME,
                  jurisdiction: appEnv.OPERATOR_JURISDICTION ?? null,
                  contact: appEnv.OPERATOR_CONTACT ?? null,
              }
            : null,
    )
    .client((): Operator => null);
/*
 * Whose name the copyright line carries: the operator of this instance, as the
 * legal pages name them, or HushOS when none is set. Asked once per visit and
 * kept, since every public page draws the footer.
 */
const getOperatorNameServerFn = createServerFn().handler(() => appEnv.OPERATOR_NAME ?? null);
export const operatorNameQueryOptions = queryOptions({
    queryKey: ['operator', 'name'],
    queryFn: () => getOperatorNameServerFn(),
    staleTime: Number.POSITIVE_INFINITY,
});
/* Where Help in the account menu writes to (HELP_CONTACT), or nothing when unset. */
const getHelpContactServerFn = createServerFn().handler(() => appEnv.HELP_CONTACT ?? null);
export const helpContactQueryOptions = queryOptions({
    queryKey: ['help', 'contact'],
    queryFn: () => getHelpContactServerFn(),
    staleTime: Number.POSITIVE_INFINITY,
});
/* Where "Talk to us" writes to (SALES_CONTACT), or nothing when unset, as on most self-hosted servers. */
const getSalesContactServerFn = createServerFn().handler(() => appEnv.SALES_CONTACT ?? null);
export const salesContactQueryOptions = queryOptions({
    queryKey: ['sales', 'contact'],
    queryFn: () => getSalesContactServerFn(),
    staleTime: Number.POSITIVE_INFINITY,
});
/*
 * The Android app's Google Play listing (PLAY_STORE_URL), for StoreLinks, or nothing when unset,
 * as on most self-hosted servers: the store listings are hushos.com's own. Known on the server, so
 * the first document already has the badge, and never refetched.
 */
const getPlayStoreServerFn = createServerFn().handler(() => appEnv.PLAY_STORE_URL ?? null);
export const playStoreQueryOptions = queryOptions({
    queryKey: ['stores', 'play'],
    queryFn: () => getPlayStoreServerFn(),
    staleTime: Number.POSITIVE_INFINITY,
});
export function playStoreHint(queryClient: QueryClient) {
    return queryClient.ensureQueryData(playStoreQueryOptions);
}
/* The iPhone app's App Store listing (APP_STORE_URL), the same way. */
const getAppStoreServerFn = createServerFn().handler(() => appEnv.APP_STORE_URL ?? null);
export const appStoreQueryOptions = queryOptions({
    queryKey: ['stores', 'apple'],
    queryFn: () => getAppStoreServerFn(),
    staleTime: Number.POSITIVE_INFINITY,
});
export function appStoreHint(queryClient: QueryClient) {
    return queryClient.ensureQueryData(appStoreQueryOptions);
}
export function operatorHint(queryClient: QueryClient) {
    return queryClient.ensureQueryData(operatorNameQueryOptions);
}

/* The address of a page's card image, or the site's own. */
export const cardUrl = (origin: string, card?: string) =>
    new URL(card ? `/og/${card}.jpg` : '/og.jpg', origin).href;

/*
 * The full set of tags a shared link needs, for any public page: title and
 * description, the Open Graph and Twitter fields, and the site's image, so a
 * post or a comparison unfurls with a card rather than a bare link. The tab
 * adds the site's name to a title that doesn't already say it and has room.
 */
const TAB_TITLE_MAX = 60;
const tabTitle = (title: string) => {
    const named = `${title} · HushOS`;
    return title.includes('HushOS') || named.length > TAB_TITLE_MAX ? title : named;
};

export function pageSocialMeta(input: {
    origin: string;
    path: string;
    title: string;
    description: string;
    type?: 'website' | 'article';
    /* The card's key under /og/<key>.jpg; the site card when absent. */
    card?: string;
}) {
    const image = cardUrl(input.origin, input.card);
    return [
        { title: tabTitle(input.title) },
        { name: 'description', content: input.description },
        { property: 'og:type', content: input.type ?? 'website' },
        { property: 'og:site_name', content: 'HushOS' },
        { property: 'og:title', content: input.title },
        { property: 'og:description', content: input.description },
        { property: 'og:url', content: new URL(input.path, input.origin).href },
        { property: 'og:image', content: image },
        { property: 'og:image:type', content: 'image/jpeg' },
        { property: 'og:image:width', content: '1200' },
        { property: 'og:image:height', content: '630' },
        { property: 'og:image:alt', content: input.title },
        { name: 'twitter:card', content: 'summary_large_image' },
        { name: 'twitter:site', content: '@TheHushOS' },
        { name: 'twitter:title', content: input.title },
        { name: 'twitter:description', content: input.description },
        { name: 'twitter:image', content: image },
    ];
}

/*
 * A card for a page that is not indexed (sign-in, sign-up, a shared link): the
 * image and the words a chat app shows when the address is pasted, and nothing
 * that names the page's own contents. No og:url, so a link's path is never repeated.
 * The origin comes from the route's loader, as everywhere else, so the server's and
 * the browser's tags agree.
 */
export function cardMeta(input: {
    origin: string;
    card: string;
    title: string;
    description: string;
}) {
    const image = cardUrl(input.origin, input.card);
    return [
        { property: 'og:type', content: 'website' },
        { property: 'og:site_name', content: 'HushOS' },
        { property: 'og:title', content: input.title },
        { property: 'og:description', content: input.description },
        { property: 'og:image', content: image },
        { property: 'og:image:type', content: 'image/jpeg' },
        { property: 'og:image:width', content: '1200' },
        { property: 'og:image:height', content: '630' },
        { property: 'og:image:alt', content: input.title },
        { name: 'twitter:card', content: 'summary_large_image' },
        { name: 'twitter:site', content: '@TheHushOS' },
        { name: 'twitter:title', content: input.title },
        { name: 'twitter:description', content: input.description },
        { name: 'twitter:image', content: image },
    ];
}

/*
 * The front page's tags. What only some servers offer, a free plan's size and family plans, is
 * said only by those that do.
 */
export function publicSocialMeta(input: {
    origin: string;
    /* The free allowance in words ("2 GB"), on a server that sells plans. */
    free: string | null;
    families: boolean;
}) {
    const description = [
        "A drive that locks every file on your own device before it uploads, so we can't open it.",
        input.free
            ? `${input.free} free, on the web, iPhone and Android.`
            : 'On the web, iPhone and Android. Open source; run it yourself if you like.',
        ...(input.families ? ['Families of up to 20.'] : []),
    ].join(' ');
    return pageSocialMeta({
        origin: input.origin,
        path: '/',
        title: 'HushOS: private cloud storage for you and your family',
        description,
    });
}
