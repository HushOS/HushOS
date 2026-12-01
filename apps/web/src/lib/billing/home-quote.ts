import type { Catalogue } from '@hushos/billing/api';
import { type LocaleHint, pickCurrency } from '@/lib/billing/currency';
import { currenciesOf, startingPrice } from '@/lib/billing/plans';

/* The starting price as the page shows it, in `currency`. */
export type StartingPrice = { paid: string; line: string; currency: string };

/*
 * The catalogue read for the home page and when, with the starting price when it has one: a
 * server selling only family plans has no personal price, but its catalogue still seeds the
 * browser's cache, so going on to /pricing asks for nothing again.
 */
export type HomeQuote = { price: StartingPrice | null; catalogue: Catalogue; readAt: number };

/*
 * The catalogue and the starting price in the visitor's currency, as the pricing page picks it,
 * or null when either read fails or the two together take longer than `waitMs`. Both reads are under the one deadline
 * and the one catch: a slow or failing locale lookup must not show a late price or reach the page
 * as an error, any more than a slow or failing catalogue.
 */
export function quoteWithin(
    read: { catalogue: () => Promise<Catalogue>; hint: () => Promise<LocaleHint> },
    waitMs: number,
    now: () => number = Date.now,
): Promise<HomeQuote | null> {
    const quote = Promise.resolve()
        .then(() => Promise.all([read.catalogue(), read.hint()]))
        .then(([catalogue, hint]): HomeQuote => {
            const currencies = currenciesOf(catalogue.plans);
            const currency = pickCurrency({
                hint,
                available: currencies,
                fallback: currencies[0] ?? 'usd',
            });
            const price = startingPrice(catalogue, currency);
            return { price: price && { ...price, currency }, catalogue, readAt: now() };
        })
        .catch(() => null);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
    });
    return Promise.race([quote, deadline]).finally(() => clearTimeout(timer));
}
