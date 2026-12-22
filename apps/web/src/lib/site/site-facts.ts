import { appEnv } from '@hushos/env/app';
import { billingEnabled } from '@hushos/billing/server';
import { createIsomorphicFn, createServerFn } from '@tanstack/react-start';
import { familyPageExists } from '@/lib/billing/family-page.server';
import { keptOnce } from '@/lib/site/kept-once';

/*
 * What this server says of itself to everybody alike, on every page. Nothing here is about the
 * visitor or an account.
 */
export type SiteFacts = {
    /* Whether this instance sells plans. */
    billingEnabled: boolean;
    /* Whether it sells family plans the comparison page can compare: that page, and every link to it, only then. */
    familiesSold: boolean;
    /*
     * The free allowance (INITIAL_STORAGE_QUOTA_BYTES), as bytes in a string, so the first document
     * already says "Start free with 2 GB" instead of growing the words after the catalogue arrives.
     */
    freeQuotaBytes: string;
    /* Whose name the copyright line carries: this instance's operator, or HushOS when none is set. */
    operatorName: string | null;
    /*
     * The apps' store listings (PLAY_STORE_URL, APP_STORE_URL), or nothing when unset, as on most
     * self-hosted servers: the listings are hushos.com's own.
     */
    playStoreUrl: string | null;
    appStoreUrl: string | null;
};

const getSiteFactsServerFn = createServerFn().handler(async (): Promise<SiteFacts> => ({
    billingEnabled: billingEnabled(),
    familiesSold: await familyPageExists(),
    freeQuotaBytes: appEnv.INITIAL_STORAGE_QUOTA_BYTES.toString(),
    operatorName: appEnv.OPERATOR_NAME ?? null,
    playStoreUrl: appEnv.PLAY_STORE_URL ?? null,
    appStoreUrl: appEnv.APP_STORE_URL ?? null,
}));

const kept = keptOnce(() => getSiteFactsServerFn());

/*
 * Read on the server for each document. The browser has them from the document and keeps them until
 * the page is loaded again (`keepSiteFacts`), and asks, once and for all of them together, only when
 * it moves before that. They stay out of the query cache on purpose: a sign-in empties it, and it
 * drops what came with the document after five minutes, and either way the next press waited for
 * the server.
 */
export const siteFacts = createIsomorphicFn()
    .server(() => getSiteFactsServerFn())
    .client(() => kept.read());

/*
 * The document's own answer, kept by the browser as the page comes to life: these six and nothing
 * else of the page's context. One whose root failed has none, and they are asked for instead.
 */
export function keepSiteFacts(context: Partial<SiteFacts>) {
    const {
        billingEnabled,
        familiesSold,
        freeQuotaBytes,
        operatorName = null,
        playStoreUrl = null,
        appStoreUrl = null,
    } = context;
    if (billingEnabled === undefined || familiesSold === undefined || freeQuotaBytes === undefined)
        return;
    kept.keep({
        billingEnabled,
        familiesSold,
        freeQuotaBytes,
        operatorName,
        playStoreUrl,
        appStoreUrl,
    });
}
