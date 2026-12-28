import type { Catalogue } from '@hushos/billing/api';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { cn } from 'cn';
import { yearFor } from '@/components/site/family/seats';
import { Shot } from '@/components/site/screenshot';
import {
    container,
    Faq,
    H1,
    H2,
    LastCall,
    section,
    sectionColumns,
    sectionHeading,
    SitePage,
    StartFree,
} from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { Versus, type VersusRow } from '@/components/site/versus';
import { quoteStartingPrice } from '@/lib/billing/billing';
import { familyTierName, priceOf, tiersOf, yearlyFamilies } from '@/lib/billing/plans';
import { formatMoney, formatQuota } from '@/lib/platform/format';
import type { Comparison, Pick, PriceRow } from '@/lib/site/compare';
import { comparisonNames, FAMILY_TOPIC, OPEN_TOPIC } from '@/lib/site/compare-names';
import { formatDate } from '@/lib/site/dates';
import { pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { breadcrumbs, jsonLd, organization } from '@/lib/site/structured-data';

/*
 * One page per service people ask about, from the same data: who should pick which, as many
 * reasons on each side; the questions a person choosing a drive has, answered for both; what a
 * year costs; a picture of ours; and how to move. No ticks or crosses: the reader decides.
 */

const dollars = (cents: number) => formatMoney(cents, 'usd');

/*
 * The price rows with HushOS's side from the live catalogue, so it never drifts from what checkout
 * charges. A row whose plan this server doesn't sell in dollars is left out, and without one that
 * it does sell there's nothing to compare.
 */
function priceRows(rows: PriceRow[], catalogue: Catalogue): VersusRow[] {
    const families = yearlyFamilies(catalogue.families);
    const tiers = tiersOf(catalogue.plans);
    const ours = ({ ours: size, people }: PriceRow) => {
        if (!size) return { short: 'No plan this size.' };
        if (people > 1) {
            const family = families.find(({ plan }) => formatQuota(plan.quotaBytes) === size);
            return (
                family && {
                    short: `${dollars(yearFor(family, people))} a year.`,
                    detail: `${familyTierName(family.plan)}, ${size}`,
                }
            );
        }
        const tier = tiers.find(({ quotaBytes }) => formatQuota(quotaBytes) === size);
        const price = tier?.year && priceOf(tier.year, 'usd');
        return price?.currency === 'usd'
            ? { short: `${dollars(price.amount)} a year.`, detail: `${tier!.name}, ${size}` }
            : undefined;
    };
    if (!rows.some((row) => row.ours && ours(row))) return [];
    return rows.flatMap((row) => {
        const hushos = ours(row);
        if (!hushos) return [];
        const other =
            'none' in row.other
                ? { short: row.other.none, detail: row.other.detail }
                : { short: `${row.other.year} a year.`, detail: row.other.plan };
        return [{ topic: row.who, hushos, other }];
    });
}

/*
 * The comparison as data, naming both products, and the page's questions as it shows them. No
 * dateModified: `checked` is when facts were read, not when the page changed.
 */
function comparisonData(origin: string, { slug, name, title, description, questions }: Comparison) {
    const path = `/vs/${slug}`;
    return jsonLd(
        organization(origin),
        {
            '@type': 'WebPage',
            url: `${origin}${path}`,
            name: title,
            description,
            publisher: { '@id': `${origin}/#organization` },
            about: [
                { '@type': 'SoftwareApplication', '@id': `${origin}/#app`, name: 'HushOS' },
                { '@type': 'SoftwareApplication', name },
            ],
        },
        {
            '@type': 'FAQPage',
            mainEntity: questions.map(({ q, a }) => ({
                '@type': 'Question',
                name: q,
                acceptedAnswer: { '@type': 'Answer', text: a },
            })),
        },
        breadcrumbs(origin, [{ name: `HushOS vs ${name}`, path }]),
    );
}

export const Route = createFileRoute('/vs/$slug')({
    loader: async ({ params, context }) => {
        // Loaded here, not imported above: the route tree reaches every page, and this is a lot of words.
        const { findComparison } = await import('@/lib/site/compare');
        const comparison = findComparison(params.slug);
        if (!comparison) throw notFound();
        // Billing that's slow or can't be read leaves the prices out, never holds up the page.
        const quote =
            comparison.prices && context.billingEnabled
                ? await quoteStartingPrice(context.queryClient)
                : null;
        return {
            origin: publicOrigin(),
            comparison,
            prices:
                comparison.prices && quote?.catalogue.enabled
                    ? priceRows(comparison.prices.rows, quote.catalogue)
                    : [],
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

const moreLink = 'mt-2 flex min-h-8 w-fit items-center text-base text-link pointer-coarse:min-h-11';

function ComparePage() {
    const { comparison, prices } = Route.useLoaderData();
    const { familiesSold, billingEnabled } = Route.useRouteContext();
    const { name, maker } = comparison;
    const rows = comparison.rows.map((row): VersusRow => {
        if (row.topic === OPEN_TOPIC)
            return {
                ...row,
                more: (
                    <Link to="/security" className={moreLink}>
                        How we lock them
                    </Link>
                ),
            };
        // The family page exists only where this server sells family plans.
        if (row.topic === FAMILY_TOPIC && familiesSold)
            return {
                ...row,
                more: (
                    <Link to="/family-cloud-storage" className={moreLink}>
                        HushOS for a family
                    </Link>
                ),
            };
        return row;
    });
    const steps = [
        { title: 'Get your files out', text: comparison.getOut },
        {
            title: 'Drop them on HushOS',
            text: 'Drag the folders onto your drive in the browser. They keep their shape.',
        },
        {
            title: 'Let it run',
            text: 'Keep the page open. Everything is locked on your computer as it goes, and a dropped connection only pauses it.',
        },
    ];
    // Sections take turns on the quiet ground, with or without the prices between them.
    const quiet = (on: boolean) => cn(section, on && 'bg-muted');
    const priced = prices.length > 0;
    return (
        <SitePage identity="compare">
            <SiteHeader />
            <main className="flex-1 text-[17px] leading-[1.6]">
                <div className="id-band pt-9 pb-10 sm:pt-16 sm:pb-18">
                    <div className={container}>
                        <H1 className="text-[43px] leading-[1.02] lg:text-[72px] lg:leading-[1.02]">
                            HushOS or {name}?
                        </H1>
                        <p className="mt-4.5 max-w-[34em] text-lg leading-normal text-pretty sm:text-[21px]">
                            {comparison.summary}
                        </p>
                        <StartFree className="mt-6.5 max-sm:w-full" />
                        <div className="mt-7 grid gap-4 sm:mt-10 md:grid-cols-2 lg:gap-6">
                            <Picks title="Choose HushOS if" items={comparison.ours} />
                            <Picks title={`Choose ${name} if`} items={comparison.theirs} />
                        </div>
                    </div>
                </div>

                <section className={quiet(false)}>
                    <div className={container}>
                        <H2 className={cn(sectionHeading, 'mb-7')}>Side by side</H2>
                        <Versus
                            name={name}
                            label={`HushOS and ${name}, side by side`}
                            rows={rows}
                        />
                        <p className="mt-7 max-w-[53em] text-[15px] text-pretty text-muted-foreground">
                            {!billingEnabled && 'HushOS’s answers are for hushos.com. '}
                            From {maker}’s own pages, checked{' '}
                            <time dateTime={comparison.checked}>
                                {formatDate(comparison.checked)}
                            </time>
                            :{' '}
                            {comparison.sources.map(({ label, url }, index) => (
                                <span key={url}>
                                    {index > 0 && ', '}
                                    <a
                                        href={url}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="text-link"
                                    >
                                        {label}
                                    </a>
                                </span>
                            ))}
                            .{' '}
                            <a
                                href="https://github.com/HushOS/HushOS/issues"
                                target="_blank"
                                rel="noreferrer"
                                className="text-link"
                            >
                                Tell us
                            </a>{' '}
                            if something is out of date.
                        </p>
                    </div>
                </section>

                {priced && (
                    <section className={quiet(true)}>
                        <div className={container}>
                            <H2 className={cn(sectionHeading, 'mb-7')}>What a year costs</H2>
                            <Versus
                                name={name}
                                label={`What a year of HushOS and ${name} costs`}
                                rows={prices}
                                brief
                            />
                            <p className="mt-7 max-w-[53em] text-[15px] text-pretty text-muted-foreground">
                                US dollars, before tax. {comparison.prices?.note}
                            </p>
                        </div>
                    </section>
                )}

                <Picture which={familiesSold ? comparison.picture : 'share'} quiet={!priced} />

                <section className={quiet(priced)}>
                    <div className={container}>
                        <H2 className={sectionHeading}>Moving from {name}</H2>
                        <ol className="mt-8 grid gap-x-12 gap-y-6.5 md:grid-cols-3">
                            {steps.map(({ title, text }) => (
                                <li key={title}>
                                    <h3 className="mb-2 text-[21px] leading-snug font-bold">
                                        {title}
                                    </h3>
                                    <p className="text-pretty text-muted-foreground">{text}</p>
                                </li>
                            ))}
                        </ol>
                    </div>
                </section>

                <section className={quiet(!priced)}>
                    <div className={cn(container, sectionColumns)}>
                        <H2 className={sectionHeading}>Questions people ask</H2>
                        <Faq items={comparison.questions} />
                    </div>
                </section>

                <LastCall title="Try it with one folder.">
                    {billingEnabled
                        ? 'Free to start, no card needed. Pay only if you want more room.'
                        : 'Make an account and drop your first files in.'}
                </LastCall>

                <nav aria-label="Also compared" className={cn(container, 'pb-12 text-[15px]')}>
                    <ul className="flex flex-wrap gap-x-4 pointer-coarse:[&_a]:min-h-11">
                        <li className="flex min-h-8 items-center font-bold" aria-hidden="true">
                            Also compared:
                        </li>
                        {comparisonNames
                            .filter(({ slug }) => slug !== comparison.slug)
                            .map((entry) => (
                                <li key={entry.slug} className="flex">
                                    <Link
                                        to="/vs/$slug"
                                        params={{ slug: entry.slug }}
                                        className="inline-flex min-h-8 items-center text-link"
                                    >
                                        vs {entry.name}
                                    </Link>
                                </li>
                            ))}
                    </ul>
                </nav>
            </main>
            <SiteFooter />
        </SitePage>
    );
}

/* One side's reasons. The two cards stretch to the same height, whatever each says. */
function Picks({ title, items }: { title: string; items: Pick[] }) {
    return (
        <section className="rounded-2xl bg-[var(--id-raised,var(--card))] p-5 text-foreground sm:rounded-[20px] sm:p-7">
            <h2 className="text-2xl leading-tight font-extrabold tracking-[-0.02em] text-balance sm:text-[28px]">
                {title}
            </h2>
            <ul className="mt-5 grid gap-4">
                {items.map(({ want, does }) => (
                    <li key={want} className="text-pretty">
                        <b className="block font-bold">{want}</b>
                        <span className="text-muted-foreground">{does}</span>
                    </li>
                ))}
            </ul>
        </section>
    );
}

const shotSizes = '(min-width: 72rem) 37rem, (min-width: 48rem) 54vw, 100vw';

const pictures = {
    family: {
        title: 'One drive, and a place each.',
        text: 'The lease, the vaccination cards and the holiday photos go in the family folders, where everyone can open them. Your own files stay in My files, and nobody else in the family can look there.',
        shot: (
            <Shot
                name="family-folders"
                alt="The Lindqvist family’s folders in a browser: Car, Family, Household, Lisbon 2026, School, Summer house and Vaccination cards."
                width={2560}
                height={1600}
                sizes={shotSizes}
            />
        ),
    },
    share: {
        title: 'You can always see who can open it.',
        text: 'Every file says who it’s for: only you, the people you chose, or anyone with the link. Add somebody, set an end date, or stop sharing, all in one place.',
        shot: (
            <Shot
                name="share"
                alt="The Share dialog, Who can open this?: Jonas can view the Holidays folder, and a link lets anyone with it view."
                width={2560}
                height={2080}
                sizes={shotSizes}
            />
        ),
    },
};

function Picture({ which, quiet }: { which: keyof typeof pictures; quiet: boolean }) {
    const { title, text, shot } = pictures[which];
    return (
        <section className={cn(section, quiet && 'bg-muted')}>
            <div
                className={cn(
                    container,
                    'grid items-center gap-x-18 gap-y-10 md:grid-cols-[7fr_5fr]',
                )}
            >
                {shot}
                <div className="max-md:row-start-1">
                    <H2 className={sectionHeading}>{title}</H2>
                    <p className="mt-5 text-pretty text-muted-foreground">{text}</p>
                </div>
            </div>
        </section>
    );
}
