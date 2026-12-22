import type { OfferLanding, Plan } from '@hushos/billing/api';
import { createFileRoute, Link, notFound, useNavigate } from '@tanstack/react-router';
import { ArrowRightIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Cover } from '@/components/site/cover';
import { PendingLabel } from '@/components/shared/motion';
import { SitePage } from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { Button, buttonVariants } from '@/components/ui/button';
import { localeHintQueryOptions } from '@/lib/billing/billing';
import { billingApi } from '@/lib/billing/billing-api';
import { pickCurrency } from '@/lib/billing/currency';
import { moneyFontLinks } from '@/lib/platform/fonts';
import { authError } from '@/lib/platform/form';
import { formatQuota, formatMoney } from '@/lib/platform/format';
import { usePageRestored } from '@/lib/platform/page-restore';
import {
    describeDiscount,
    discountAmount,
    discounted,
    getOfferLandingServerFn,
    ticketWord,
} from '@/lib/billing/growth';
import { growthApi } from '@/lib/billing/growth-api';
import { currenciesOf, priceOf, tiersOf } from '@/lib/billing/plans';
import { cardMeta, publicOrigin } from '@/lib/site/social';

/* Yearly first and named as the pricing page names them, in the prices and the buttons alike. */
const periods = ['year', 'month'] as const;
const periodLabel = { month: 'Monthly', year: 'Yearly' } as const;

/*
 * An offer page: a creator's discount, by their slug or code, or a code the
 * operator made at Polar and shared as a link. The plans are priced with the
 * discount. Signing up from here carries the code, so the discount is already
 * applied at checkout; anyone can also type the code there. A creator without a
 * discount at Polar keeps the page, their name and the sign-ups, with no word of one.
 */
function headOf({ kind, name, terms }: OfferLanding) {
    if (!terms)
        return {
            title: `HushOS · ${name}`,
            description: `HushOS through ${name}: private storage that is simple to use.`,
            card: {
                title: 'Private storage, simple to use',
                description: `HushOS through ${name}.`,
            },
        };
    const amount = `${discountAmount(terms)} off HushOS`;
    const offer = describeDiscount(terms);
    return {
        title: kind === 'affiliate' ? `${amount} · ${name}` : amount,
        description:
            kind === 'affiliate'
                ? `${offer} on HushOS through ${name}: private storage that is simple to use.`
                : `${offer} on HushOS, private storage that is simple to use.`,
        card: {
            title: amount,
            description: `${offer}. Private storage that is simple to use.`,
        },
    };
}

export const Route = createFileRoute('/go/$slug')({
    loader: async ({ context, params }) => {
        const landing = await getOfferLandingServerFn({ data: { slug: params.slug } });
        if (!landing) throw notFound();
        // Priced as the pricing page would price it for this visitor: by their
        // country or language, out of the currencies every plan carries.
        const hint = await context.queryClient.ensureQueryData(localeHintQueryOptions);
        const currencies = currenciesOf(landing.catalogue.plans);
        const currency = pickCurrency({
            hint,
            available: currencies,
            fallback: currencies[0] ?? 'usd',
        });
        return { origin: publicOrigin(), landing, currency, slug: params.slug };
    },
    headers: () => ({ 'Cache-Control': 'private, no-store' }),
    head: ({ loaderData }) => {
        if (!loaderData) return {};
        const { title, description, card } = headOf(loaderData.landing);
        return {
            meta: [
                { title },
                { name: 'description', content: description },
                { name: 'robots', content: 'noindex' },
                // A creator's offer has its own card; a Polar code shares the fixed one.
                ...cardMeta({
                    origin: loaderData.origin,
                    card:
                        loaderData.landing.kind === 'affiliate' ? `go-${loaderData.slug}` : 'offer',
                    ...card,
                }),
            ],
            // Opened cold from a link: prices in rupees need the rest of the font up front.
            links: moneyFontLinks(loaderData.currency),
        };
    },
    component: OfferPage,
});

function OfferPage() {
    const { landing, currency } = Route.useLoaderData();
    const { hasSession } = Route.useRouteContext();
    const limited = new Set(landing.productIds);
    // An offer limited to some plans shows only those, and only the intervals it covers.
    const tiers = tiersOf(landing.catalogue.plans)
        .map((tier) => ({
            ...tier,
            month:
                tier.month && (!limited.size || limited.has(tier.month.id))
                    ? tier.month
                    : undefined,
            year: tier.year && (!limited.size || limited.has(tier.year.id)) ? tier.year : undefined,
        }))
        .filter((tier) => tier.month || tier.year);
    const { terms } = landing;
    const offer = terms && describeDiscount(terms);
    const appliesTo = limited.size
        ? landing.catalogue.plans
              .filter((plan) => limited.has(plan.id))
              .map((plan) => plan.name)
              .join(', ') || 'Selected plans'
        : 'Every paid plan';
    const ends = landing.endsAt
        ? new Date(landing.endsAt).toLocaleDateString('en-GB', {
              // As the server writes it, wherever the browser is.
              timeZone: 'UTC',
              day: 'numeric',
              month: 'long',
              year: 'numeric',
          })
        : null;
    // Signed in: the code is kept for this account's next checkout, so it applies without typing.
    // Once a visit: `terms` is a new object after every refresh of the page's data, and asking
    // again then could bring back a code the checkout has just used.
    const discounts = terms !== null;
    const [remembered, setRemembered] = useState<'pending' | 'done' | 'failed'>('pending');
    const remembering = useRef<Promise<unknown> | null>(null);
    useEffect(() => {
        if (!hasSession || !discounts) return;
        remembering.current = growthApi.rememberCoupon(landing.code).then(
            () => setRemembered('done'),
            () => setRemembered('failed'),
        );
    }, [hasSession, discounts, landing.code]);
    // Signed in, the plan's button is the checkout itself, once the code is on record.
    const navigate = useNavigate();
    const [starting, setStarting] = useState<string | null>(null);
    const [checkoutError, setCheckoutError] = useState('');
    usePageRestored(() => {
        setStarting(null);
        setCheckoutError('');
    });
    async function startCheckout(plan: Plan) {
        setStarting(plan.id);
        setCheckoutError('');
        try {
            await remembering.current;
            const { url } = await billingApi.checkout(plan.id);
            if (url) {
                window.location.assign(url);
                return;
            }
            void navigate({ to: '/app/settings/storage' });
        } catch (error) {
            setCheckoutError(authError(error));
            setStarting(null);
        }
    }
    return (
        <SitePage identity="offer">
            <SiteHeader />
            <main className="mx-auto flex w-full max-w-6xl flex-1 flex-col gap-16 px-4 py-12 sm:px-8 sm:py-20">
                <section className="grid items-start gap-10 lg:grid-cols-[minmax(0,1fr)_22rem] lg:gap-16">
                    <div className="flex flex-col gap-6">
                        <p className="text-[15px] text-muted-foreground">
                            {/* Whoever carries the offer, a creator or a campaign, named without claiming the offer is theirs. */}
                            {terms ? 'Offer · ' : 'Through '}
                            {landing.name}
                        </p>
                        <h1 className="max-w-3xl text-5xl font-bold tracking-tight text-balance sm:text-6xl">
                            {terms
                                ? `${discountAmount(terms)} off HushOS.`
                                : 'Private storage, simple to use.'}
                        </h1>
                        <p className="max-w-xl text-base leading-relaxed text-pretty text-muted-foreground sm:text-lg">
                            {terms && (
                                <>
                                    Private storage for your files, simple to use. Sign up through
                                    this page and the code{' '}
                                    <span className="font-mono text-foreground">
                                        {landing.code}
                                    </span>{' '}
                                    is applied for you: {offer}.{' '}
                                </>
                            )}
                            Every account starts free with{' '}
                            {formatQuota(landing.catalogue.freeQuotaBytes)}.
                        </p>
                        <div className="flex flex-wrap gap-3">
                            {hasSession ? (
                                <Link
                                    to="."
                                    hash="plans"
                                    className={buttonVariants({ size: 'lg' })}
                                >
                                    Pick a plan <ArrowRightIcon aria-hidden="true" />
                                </Link>
                            ) : (
                                <Link
                                    to="/register"
                                    search={{ ref: landing.code }}
                                    className={buttonVariants({ size: 'lg' })}
                                >
                                    Create your account <ArrowRightIcon aria-hidden="true" />
                                </Link>
                            )}
                        </div>
                        {hasSession && terms && (
                            <p className="text-sm text-muted-foreground" aria-live="polite">
                                {remembered === 'done'
                                    ? `${landing.code} will be applied at your next checkout.`
                                    : remembered === 'failed'
                                      ? `Type ${landing.code} at checkout to use this offer.`
                                      : 'Keeping this code for your checkout…'}
                            </p>
                        )}
                    </div>
                    {/* A ticket: the discount in dots, a perforation, then the terms (identities.css). */}
                    <aside className="rounded-xl border border-rule bg-[var(--id-raised,var(--card))]">
                        <div className="overflow-hidden rounded-t-[11px]">
                            <Cover
                                word={terms ? ticketWord(terms) : 'HUSH'}
                                tone="lime"
                                seed={landing.code}
                                // Wide enough for "20%" at twice the dot size, with room for the wash below.
                                cols={44}
                                rows={26}
                                dither
                            />
                        </div>
                        <div className="ticket-tear" />
                        <div className="px-6 pt-5 pb-6">
                            <dl className="text-sm">
                                {[
                                    ['Code', landing.code],
                                    ...(offer
                                        ? [
                                              ['Discount', offer],
                                              ['Applies to', appliesTo],
                                          ]
                                        : []),
                                    ...(ends ? [['Ends', ends]] : []),
                                    [
                                        'Free to start',
                                        formatQuota(landing.catalogue.freeQuotaBytes),
                                    ],
                                ].map(([key, value]) => (
                                    <div
                                        key={key}
                                        className="flex justify-between gap-6 border-b border-dotted border-rule py-2.5 last:border-b-0"
                                    >
                                        <dt className="text-muted-foreground">{key}</dt>
                                        <dd
                                            className={`text-right ${key === 'Code' ? 'font-mono' : ''}`}
                                        >
                                            {value}
                                        </dd>
                                    </div>
                                ))}
                            </dl>
                        </div>
                    </aside>
                </section>

                {tiers.length > 0 && (
                    <section id="plans" aria-labelledby="plans-title" className="scroll-mt-8">
                        <h2 id="plans-title" className="text-lg font-bold">
                            {terms ? `Plans with ${landing.code} applied` : 'Plans'}
                        </h2>
                        <div
                            className={`mt-6 grid gap-6 md:grid-cols-2 ${tiers.length + 1 === 4 ? 'xl:grid-cols-4' : 'lg:grid-cols-3'}`}
                        >
                            {/* The offer is on paid plans, but nobody has to take one: free is a choice here too. */}
                            <article className="flex flex-col gap-6 rounded-xl border border-rule px-6 py-6">
                                <div className="flex flex-1 flex-col gap-2">
                                    <h3 className="text-[17px] font-bold">Free</h3>
                                    <p className="text-3xl font-bold tracking-tight tabular-nums">
                                        {formatQuota(landing.catalogue.freeQuotaBytes)}
                                    </p>
                                    <p className="text-sm leading-relaxed text-muted-foreground">
                                        The same protection as every paid plan, with no card.
                                        {terms &&
                                            ' The code stays on your account if you want more room later.'}
                                    </p>
                                </div>
                                {hasSession ? (
                                    <Link
                                        to="/app/drive"
                                        className={buttonVariants({ variant: 'outline' })}
                                    >
                                        Go to Drive
                                    </Link>
                                ) : (
                                    <Link
                                        to="/register"
                                        search={{ ref: landing.code }}
                                        className={buttonVariants({ variant: 'outline' })}
                                    >
                                        Start free
                                    </Link>
                                )}
                            </article>
                            {tiers.map((tier) => (
                                <article
                                    key={tier.key}
                                    className={`flex flex-col gap-6 rounded-xl border px-6 py-6 ${tier.recommended ? 'border-primary ring-3 ring-accent' : 'border-rule'}`}
                                >
                                    <div className="flex flex-1 flex-col gap-2">
                                        <h3 className="text-[17px] font-bold">{tier.name}</h3>
                                        <p className="text-3xl font-bold tracking-tight tabular-nums">
                                            {formatQuota(tier.quotaBytes)}
                                        </p>
                                        {tier.description && (
                                            <p className="text-sm leading-relaxed text-muted-foreground">
                                                {tier.description}
                                            </p>
                                        )}
                                    </div>
                                    <dl className="text-sm tabular-nums">
                                        {periods.map((interval) => {
                                            const plan = tier[interval];
                                            if (!plan) return null;
                                            const price = priceOf(plan, currency);
                                            const after =
                                                terms &&
                                                discounted(price.amount, price.currency, terms);
                                            return (
                                                <div
                                                    key={interval}
                                                    className="flex items-baseline justify-between gap-4 border-b border-dotted border-rule py-2.5 last:border-b-0"
                                                >
                                                    <dt className="text-muted-foreground">
                                                        {periodLabel[interval]}
                                                    </dt>
                                                    <dd className="flex items-baseline gap-3">
                                                        {after === null ? (
                                                            <span className="text-lg font-bold">
                                                                {formatMoney(
                                                                    price.amount,
                                                                    price.currency,
                                                                )}
                                                            </span>
                                                        ) : (
                                                            <>
                                                                <s className="text-muted-foreground">
                                                                    {formatMoney(
                                                                        price.amount,
                                                                        price.currency,
                                                                    )}
                                                                </s>
                                                                <span className="text-lg font-bold">
                                                                    {formatMoney(
                                                                        after,
                                                                        price.currency,
                                                                    )}
                                                                </span>
                                                            </>
                                                        )}
                                                    </dd>
                                                </div>
                                            );
                                        })}
                                    </dl>
                                    <div className="flex flex-col gap-2">
                                        {hasSession ? (
                                            // One button per period: the checkout opens with the code applied.
                                            periods.map((interval) => {
                                                const plan = tier[interval];
                                                if (!plan) return null;
                                                return (
                                                    <Button
                                                        key={plan.id}
                                                        variant={
                                                            tier.recommended && interval === 'year'
                                                                ? 'default'
                                                                : 'outline'
                                                        }
                                                        className="w-full justify-between"
                                                        disabled={starting !== null}
                                                        onClick={() => void startCheckout(plan)}
                                                    >
                                                        <PendingLabel
                                                            pending={starting === plan.id}
                                                            idle={`Subscribe ${periodLabel[interval].toLowerCase()}`}
                                                            busy="Opening checkout…"
                                                        />
                                                        <ArrowRightIcon aria-hidden="true" />
                                                    </Button>
                                                );
                                            })
                                        ) : (
                                            <Link
                                                to="/register"
                                                search={{
                                                    ref: landing.code,
                                                    plan: (tier.year ?? tier.month)?.id,
                                                }}
                                                className={buttonVariants({
                                                    variant: tier.recommended
                                                        ? 'default'
                                                        : 'outline',
                                                    className: 'w-full justify-between',
                                                })}
                                            >
                                                Start with this plan
                                                <ArrowRightIcon aria-hidden="true" />
                                            </Link>
                                        )}
                                    </div>
                                </article>
                            ))}
                        </div>
                        {checkoutError && (
                            <p
                                role="alert"
                                className="mt-6 rounded-xs bg-destructive-soft px-4 py-3 text-sm text-destructive"
                            >
                                {checkoutError}
                            </p>
                        )}
                        <p className="mt-6 max-w-3xl text-xs leading-relaxed text-muted-foreground">
                            Prices before tax, in the plan's default currency; the checkout shows
                            your own
                            {terms
                                ? ', and takes a fixed amount off in its own currency. The discount comes off every payment it applies to, as described above.'
                                : '.'}
                        </p>
                    </section>
                )}
            </main>
            <SiteFooter />
        </SitePage>
    );
}
