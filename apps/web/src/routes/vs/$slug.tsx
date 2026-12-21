import type { Catalogue } from '@hushos/billing/api';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { cn } from 'cn';
import type { ReactNode } from 'react';
import { Cover } from '@/components/site/cover';
import { container, H1, H2, Lede, SitePage, StartFree } from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { catalogueQueryOptions } from '@/lib/billing/billing';
import { familyPrice, priceOf, TAX_LINE, tiersOf } from '@/lib/billing/plans';
import { formatMoney, formatQuota } from '@/lib/platform/format';
import { type Answer, type Comparison, comparisons, findComparison } from '@/lib/site/compare';
import { formatDate } from '@/lib/site/content';
import { pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { breadcrumbs, day, jsonLd, organization } from '@/lib/site/structured-data';

/*
 * One page per service people ask about, from the same data: the questions a
 * person choosing a drive actually has, each answered for both with a short
 * answer first and the detail under it, then where each is the better pick at
 * the same size, and how to move files across. No ticks or crosses: the
 * reader decides.
 */

/*
 * HushOS's yearly prices in US dollars, from the live catalogue so they never drift from what
 * checkout charges. Null where there are none in dollars, or this server sells nothing.
 */
function hushosPrice(catalogue: Catalogue): Answer | null {
    const dollars = (cents: number) => formatMoney(cents, 'usd');
    const plans = tiersOf(catalogue.plans).flatMap(({ year }) => {
        const price = year && priceOf(year, 'usd');
        return price?.currency === 'usd'
            ? [{ year: dollars(price.amount), storage: formatQuota(year!.quotaBytes) }]
            : [];
    });
    const first = plans[0];
    const each = plans.map((plan) => `${plan.year} for ${plan.storage}`);
    if (!catalogue.enabled || !first) return null;
    const family = catalogue.families.find((plan) => plan.interval === 'year');
    const price = family && familyPrice(family, 'usd');
    return {
        short: `From ${first.year} a year.`,
        detail: [
            `${each.length > 1 ? `${each.slice(0, -1).join(', ')} and ${each.at(-1)}` : each[0]}.`,
            family && price?.currency === 'usd'
                ? `Family plans start at ${dollars(price.base)} for ${family.includedMembers} people and ${formatQuota(family.quotaBytes)}, and each person more is ${dollars(price.perMember)}, up to ${family.maxMembers}.`
                : '',
            TAX_LINE,
        ]
            .filter(Boolean)
            .join(' '),
    };
}

/* The comparison with its price row, after the free storage; without one if HushOS's prices can't be read. */
function withPrices(comparison: Comparison, hushos: Answer | null): Comparison {
    const { price } = comparison;
    if (!price || !hushos) return comparison;
    const at = comparison.rows.findIndex((row) => row.topic === 'Free storage') + 1;
    const other = {
        short: price.short,
        detail: `${price.detail} Checked on ${formatDate(price.checked)}.`,
    };
    return {
        ...comparison,
        rows: [
            ...comparison.rows.slice(0, at),
            { topic: 'Price, in US dollars, paid yearly', hushos, other },
            ...comparison.rows.slice(at),
        ],
    };
}

/* The comparison as data: both products, and the later of the days its facts and prices were read. */
function comparisonData(origin: string, { slug, name, title, description, ...rest }: Comparison) {
    const path = `/vs/${slug}`;
    const checked = [rest.checked, rest.price?.checked ?? ''].sort().at(-1)!;
    return jsonLd(
        organization(origin),
        {
            '@type': 'WebPage',
            url: `${origin}${path}`,
            name: title,
            description,
            dateModified: day(checked),
            publisher: { '@id': `${origin}/#organization` },
            about: [
                { '@type': 'SoftwareApplication', '@id': `${origin}/#app`, name: 'HushOS' },
                { '@type': 'SoftwareApplication', name },
            ],
        },
        breadcrumbs(origin, [{ name: `HushOS vs ${name}`, path }]),
    );
}

export const Route = createFileRoute('/vs/$slug')({
    loader: async ({ params, context }) => {
        const comparison = findComparison(params.slug);
        if (!comparison) throw notFound();
        // Billing that can't be read leaves the price out, never the page.
        const catalogue =
            comparison.price && context.billingEnabled
                ? await context.queryClient.ensureQueryData(catalogueQueryOptions).catch(() => null)
                : null;
        return {
            origin: publicOrigin(),
            comparison: withPrices(comparison, catalogue && hushosPrice(catalogue)),
        };
    },
    head: ({ loaderData }) =>
        loaderData
            ? {
                  meta: pageSocialMeta({
                      origin: loaderData.origin,
                      path: `/vs/${loaderData.comparison.slug}`,
                      card: `vs-${loaderData.comparison.slug}`,
                      title: loaderData.comparison.title,
                      description: loaderData.comparison.description,
                  }),
                  links: [
                      {
                          rel: 'canonical',
                          href: `${loaderData.origin}/vs/${loaderData.comparison.slug}`,
                      },
                  ],
                  scripts: [comparisonData(loaderData.origin, loaderData.comparison)],
              }
            : {},
    component: ComparePage,
});

function ComparePage() {
    const { comparison } = Route.useLoaderData();
    const others = comparisons.filter((entry) => entry.slug !== comparison.slug);
    return (
        <SitePage identity="compare">
            <SiteHeader />
            <main className="flex-1">
                <header
                    className={cn(
                        container,
                        'grid items-center gap-10 pt-10 pb-10 lg:grid-cols-[minmax(0,1fr)_320px] lg:pt-20 lg:pb-14',
                    )}
                >
                    <div className="flex max-w-[760px] flex-col gap-5">
                        <p className="text-[15px] text-muted-foreground">
                            Checked against {comparison.maker}’s own pages on{' '}
                            <time dateTime={comparison.checked}>
                                {formatDate(comparison.checked)}
                            </time>
                        </p>
                        <H1 className="lg:text-[56px]">HushOS and {comparison.name}</H1>
                        <Lede>{comparison.summary}</Lede>
                    </div>
                    {/* The comparison's cover, as on its social card; decoration, so wide screens only. */}
                    <div className="hidden overflow-hidden rounded-xl lg:block">
                        <Cover
                            word="VS"
                            tone="mint"
                            seed={comparison.slug}
                            cols={32}
                            rows={24}
                            dither
                        />
                    </div>
                </header>

                <section aria-labelledby="questions-title" className={container}>
                    <h2 id="questions-title" className="sr-only">
                        Question by question
                    </h2>
                    <Questions comparison={comparison} />
                </section>

                <section
                    aria-label="Where each is the better pick"
                    className={cn(container, 'grid gap-10 py-14 md:grid-cols-2 md:gap-16 lg:py-20')}
                >
                    <Picks title="Choose HushOS if" items={comparison.ours} />
                    <Picks
                        title={`${comparison.name} is the better pick if`}
                        items={comparison.theirs}
                    />
                </section>

                <section aria-labelledby="moving-title" className="bg-muted">
                    <div
                        className={cn(
                            container,
                            'grid items-start gap-8 py-14 lg:grid-cols-[5fr_7fr] lg:gap-16 lg:py-20',
                        )}
                    >
                        <div className="flex flex-col gap-5">
                            <H2 id="moving-title">Moving from {comparison.name}</H2>
                            <StartFree className="w-full sm:w-fit" />
                        </div>
                        <ol className="flex flex-col">
                            {comparison.switching.map((step, index) => (
                                <li
                                    key={step}
                                    className="grid grid-cols-[32px_1fr] border-b border-rule py-4 text-[17px] leading-[1.55] text-pretty first:pt-0 last:border-b-0"
                                >
                                    <span
                                        className="font-bold text-muted-foreground tabular-nums"
                                        aria-hidden="true"
                                    >
                                        {index + 1}
                                    </span>
                                    {step}
                                </li>
                            ))}
                        </ol>
                    </div>
                </section>

                <aside className={cn(container, 'flex flex-col gap-3 py-10 lg:py-14')}>
                    <h2 className="text-[15px] font-bold">Also compared</h2>
                    <ul className="flex flex-wrap gap-x-6 gap-y-2 text-[15px]">
                        {others.map((entry) => (
                            <li key={entry.slug}>
                                <Link
                                    to="/vs/$slug"
                                    params={{ slug: entry.slug }}
                                    className="text-link"
                                >
                                    vs {entry.name}
                                </Link>
                            </li>
                        ))}
                    </ul>
                    <p className="max-w-[46.4em] pt-4 text-sm leading-relaxed text-muted-foreground">
                        Services change. If something here about {comparison.name} is out of date,{' '}
                        <a
                            href="https://github.com/HushOS/HushOS/issues"
                            target="_blank"
                            rel="noreferrer"
                            className="text-link"
                        >
                            tell us on GitHub
                        </a>{' '}
                        and we will fix it. Everything this page says about HushOS is explained step
                        by step on the{' '}
                        <Link to="/security" className="text-link">
                            security page
                        </Link>
                        .
                    </p>
                </aside>
            </main>
            <SiteFooter />
        </SitePage>
    );
}

/*
 * One list for every width. On a wide screen each question is a row with the
 * two answers in columns under one heading line; on a phone the question sits
 * on top and both answers stack under it, HushOS first, each named, in the
 * same type.
 */
function Questions({ comparison }: { comparison: Comparison }) {
    const { familiesSold } = Route.useRouteContext();
    const row = 'md:grid md:grid-cols-[24%_1fr_1fr] md:gap-x-6';
    return (
        <div className="border-t border-rule md:border-t-0">
            <div
                aria-hidden="true"
                className={cn(
                    row,
                    'hidden border-b-2 border-foreground py-3 text-[15px] font-bold',
                )}
            >
                <span />
                <span>HushOS</span>
                <span>{comparison.name}</span>
            </div>
            {comparison.rows.map((entry) => (
                <div
                    key={entry.topic}
                    className={cn(row, 'flex flex-col gap-3 border-b border-rule py-5')}
                >
                    <h3 className="text-[17px] font-bold md:text-base">{entry.topic}</h3>
                    <Reply who="HushOS" answer={entry.hushos}>
                        {entry.topic === 'Can the company read your files?' && (
                            <Link to="/security" className={moreLink}>
                                How we lock them
                            </Link>
                        )}
                        {/* The family page exists only where this server sells family plans. */}
                        {entry.topic === 'Family plans' && familiesSold && (
                            <Link to="/family-cloud-storage" className={moreLink}>
                                Family plans compared
                            </Link>
                        )}
                    </Reply>
                    <Reply who={comparison.name} answer={entry.other} />
                </div>
            ))}
        </div>
    );
}

const moreLink = 'text-link w-fit text-[15px]';

function Reply({ who, answer, children }: { who: string; answer: Answer; children?: ReactNode }) {
    return (
        <p className="flex min-w-0 flex-col gap-0.5 md:gap-1">
            <span className="text-[13px] font-semibold text-muted-foreground md:sr-only">
                {who}
            </span>
            <span className="text-base font-semibold">{answer.short}</span>
            {answer.detail && (
                <span className="text-[15px] leading-[1.55] text-pretty text-muted-foreground">
                    {answer.detail}
                </span>
            )}
            {children}
        </p>
    );
}

function Picks({ title, items }: { title: string; items: string[] }) {
    return (
        <div className="flex flex-col gap-3">
            <h2 className="text-[22px] leading-tight font-extrabold tracking-[-0.02em] text-balance sm:text-[26px]">
                {title}
            </h2>
            <ul className="flex flex-col">
                {items.map((item) => (
                    <li
                        key={item}
                        className="border-b border-rule py-3.5 text-base leading-[1.55] text-pretty last:border-b-0"
                    >
                        {item}
                    </li>
                ))}
            </ul>
        </div>
    );
}
