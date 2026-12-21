import type { FamilyPlan } from '@hushos/billing/api';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { cn } from 'cn';
import { Cover } from '@/components/site/cover';
import { familyCost } from '@/components/site/pricing/fit-answer';
import { container, H1, H2, Lede, SitePage, StartFree, TextLink } from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { catalogueQueryOptions } from '@/lib/billing/billing';
import { familyPrice, familyTierName } from '@/lib/billing/plans';
import { comparisons } from '@/lib/site/compare';
import { formatDate } from '@/lib/site/content';
import {
    familyChecked,
    noFamilyPlan,
    otherFamilyPlans,
    privacyAnswer,
} from '@/lib/site/family-compare';
import { formatMoney, formatQuota } from '@/lib/platform/format';
import { pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { breadcrumbs, day, jsonLd, organization } from '@/lib/site/structured-data';

/*
 * What a family pays for private cloud storage: HushOS's family plans, from the
 * live catalogue in US dollars, beside the family plans people ask about, with
 * whether the company can read the files. The answer comes first, in words, for
 * people and for the engines that quote it; the table and the honest exceptions
 * follow. Servers that sell nothing (most self-hosted ones) have no such page.
 */

const TITLE = 'Private cloud storage for a family';

type Row = {
    plan: string;
    people: string;
    storage: string;
    year: string;
    reads: string;
    hushos?: boolean;
    vs?: string;
};

/* HushOS's yearly family tiers in US dollars, smallest first, as the catalogue sorts them. */
function hushosFamilies(families: FamilyPlan[]) {
    return families
        .filter((plan) => plan.interval === 'year')
        .flatMap((plan) => {
            const price = familyPrice(plan, 'usd');
            return price?.currency === 'usd' ? [{ plan, price }] : [];
        });
}

const dollars = (cents: number) => formatMoney(cents, 'usd');

export const Route = createFileRoute('/family-cloud-storage')({
    loader: async ({ context }) => {
        // Only where family plans are sold, the same flag the footer, sitemap and llms.txt read.
        if (!context.familiesSold) throw notFound();
        const catalogue = await context.queryClient.ensureQueryData(catalogueQueryOptions);
        const families = catalogue.enabled ? hushosFamilies(catalogue.families) : [];
        if (!families.length) throw notFound();
        return { origin: publicOrigin(), families };
    },
    head: ({ loaderData }) => {
        if (!loaderData) return {};
        const { origin, families } = loaderData;
        const { maxMembers } = families[0]!.plan;
        const title = `Private family cloud storage for up to ${maxMembers} people: prices`;
        const description =
            'What private storage costs a family, compared: HushOS, Proton, iCloud+ and Microsoft. How many people fit, who can open the files, and what six pay.';
        const plans = [
            ...families.map(({ plan }) => `HushOS ${familyTierName(plan)}`),
            ...otherFamilyPlans.map(({ plan }) => plan),
        ];
        return {
            meta: pageSocialMeta({
                origin,
                path: '/family-cloud-storage',
                card: 'family-cloud-storage',
                title,
                description,
            }),
            links: [{ rel: 'canonical', href: `${origin}/family-cloud-storage` }],
            scripts: [
                jsonLd(
                    organization(origin),
                    {
                        '@type': 'WebPage',
                        url: `${origin}/family-cloud-storage`,
                        name: title,
                        description,
                        dateModified: day(familyChecked),
                        publisher: { '@id': `${origin}/#organization` },
                        mainEntity: {
                            '@type': 'ItemList',
                            name: 'Family plans side by side',
                            itemListElement: plans.map((name, index) => ({
                                '@type': 'ListItem',
                                position: index + 1,
                                name,
                            })),
                        },
                    },
                    breadcrumbs(origin, [{ name: TITLE, path: '/family-cloud-storage' }]),
                ),
            ],
        };
    },
    component: FamilyComparePage,
});

function FamilyComparePage() {
    const { families } = Route.useLoaderData();
    const first = families[0]!;
    const proton = otherFamilyPlans.find((plan) => plan.plan === 'Proton Family')!;
    const icloud = otherFamilyPlans.find((plan) => plan.plan === 'iCloud+ 2 TB')!;
    // A family of six on the smallest HushOS plan: the base and two more people.
    const six = familyCost({ ...first.price, includedMembers: first.plan.includedMembers }, 6);

    const rows: Row[] = [
        ...families.map(({ plan, price }) => ({
            plan: `HushOS ${familyTierName(plan)}`,
            people: `${plan.includedMembers}, up to ${plan.maxMembers} at ${dollars(price.perMember)} a year each`,
            storage: formatQuota(plan.quotaBytes),
            year: dollars(price.base),
            reads: 'No. Family folders too, once members have checked each other.',
            hushos: true,
        })),
        ...otherFamilyPlans.map((plan) => ({
            plan: plan.plan,
            people: `Up to ${plan.people}`,
            storage: plan.storage,
            year: `${dollars(plan.perYear)}${plan.billedMonthly ? ', paid monthly' : ''}`,
            reads: privacyAnswer[plan.privacy],
            vs: plan.vs,
        })),
    ];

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
                            Prices in US dollars a year, checked against each company’s own pages on{' '}
                            <time dateTime={familyChecked}>{formatDate(familyChecked)}</time>
                        </p>
                        <H1 className="lg:text-[56px]">{TITLE}</H1>
                        <Lede>
                            A family plan where nobody but your family can open the files costs{' '}
                            {dollars(first.price.base)} a year at HushOS, for{' '}
                            {first.plan.includedMembers} people and{' '}
                            {formatQuota(first.plan.quotaBytes)}. Each person more is{' '}
                            {dollars(first.price.perMember)} a year, up to {first.plan.maxMembers}.
                            Proton Family, the other plan here that keeps files private by default,
                            is {dollars(proton.perYear)} a year for up to {proton.people} people and{' '}
                            {proton.storage}.
                        </Lede>
                    </div>
                    <div className="hidden overflow-hidden rounded-xl lg:block">
                        <Cover
                            word="FAMILY"
                            tone="mint"
                            seed="family-cloud-storage"
                            cols={44}
                            rows={33}
                            dither
                        />
                    </div>
                </header>

                <section aria-labelledby="plans-title" className={cn(container, 'pb-14 lg:pb-20')}>
                    <H2 id="plans-title" className="pb-6">
                        Family plans side by side
                    </H2>
                    {/* On a phone each plan is its own block; from md up, one table. */}
                    <ul className="flex flex-col border-t border-rule md:hidden">
                        {rows.map((row) => (
                            <li
                                key={row.plan}
                                className="flex flex-col gap-2 border-b border-rule py-5"
                            >
                                <h3 className="text-[17px] font-bold">
                                    {row.vs ? (
                                        <Link
                                            to="/vs/$slug"
                                            params={{ slug: row.vs }}
                                            className="text-link"
                                        >
                                            {row.plan}
                                        </Link>
                                    ) : (
                                        row.plan
                                    )}
                                </h3>
                                <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[15px] leading-[1.5]">
                                    <dt className="text-muted-foreground">People</dt>
                                    <dd>{row.people}</dd>
                                    <dt className="text-muted-foreground">Storage</dt>
                                    <dd className="tabular-nums">{row.storage}</dd>
                                    <dt className="text-muted-foreground">A year</dt>
                                    <dd className="tabular-nums">{row.year}</dd>
                                    <dt className="text-muted-foreground">Company can read</dt>
                                    <dd>{row.reads}</dd>
                                </dl>
                            </li>
                        ))}
                    </ul>
                    <div className="hidden md:block">
                        <table className="w-full border-collapse text-left text-[15px] leading-[1.5]">
                            <thead>
                                <tr className="border-b-2 border-foreground">
                                    <th scope="col" className="py-3 pr-4 font-bold">
                                        Plan
                                    </th>
                                    <th scope="col" className="py-3 pr-4 font-bold">
                                        People
                                    </th>
                                    <th scope="col" className="py-3 pr-4 font-bold">
                                        Storage
                                    </th>
                                    <th scope="col" className="py-3 pr-4 font-bold">
                                        A year
                                    </th>
                                    <th scope="col" className="py-3 font-bold">
                                        Can the company read the files?
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map((row) => (
                                    <tr key={row.plan} className="border-b border-rule align-top">
                                        <th scope="row" className="py-4 pr-4 font-bold">
                                            {row.vs ? (
                                                <Link
                                                    to="/vs/$slug"
                                                    params={{ slug: row.vs }}
                                                    className="text-link"
                                                >
                                                    {row.plan}
                                                </Link>
                                            ) : (
                                                row.plan
                                            )}
                                        </th>
                                        <td className="py-4 pr-4">{row.people}</td>
                                        <td className="py-4 pr-4 tabular-nums">{row.storage}</td>
                                        <td className="py-4 pr-4 tabular-nums">{row.year}</td>
                                        <td className="py-4">{row.reads}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                    <p className="max-w-[46.4em] pt-5 text-[15px] leading-relaxed text-muted-foreground">
                        HushOS prices are before tax, which is added at checkout where it applies.
                        Dropbox Family and Google One’s family sharing also cover up to 6 people;
                        their prices aren’t listed here because they couldn’t be confirmed on their
                        own pages, and both companies can read the files.
                    </p>
                </section>

                <section aria-labelledby="six-title" className="bg-muted">
                    <div
                        className={cn(
                            container,
                            'grid items-start gap-8 py-14 lg:grid-cols-[5fr_7fr] lg:gap-16 lg:py-20',
                        )}
                    >
                        <H2 id="six-title">What private means for a family</H2>
                        <div className="flex flex-col gap-4 text-[17px] leading-[1.6] text-pretty">
                            <p>
                                In HushOS, each person’s own files are locked on their device, and
                                the family’s shared folders are locked for the family’s members. The
                                person who pays can’t open anyone else’s files, and neither can we.
                                Members can check each other with twelve words, any time, from the
                                family page: until two people have, whoever runs the server could
                                hand in keys of its own when someone joins.{' '}
                                <Link to="/security" hash="sees" className="text-link">
                                    How that works
                                </Link>
                                .
                            </p>
                            <p>
                                A family of six on HushOS {familyTierName(first.plan)} pays{' '}
                                {dollars(six)} a year for {formatQuota(first.plan.quotaBytes)}. The
                                same six on iCloud+ 2 TB pay {dollars(icloud.perYear)}, and Apple
                                can read each person’s files unless they turn on Advanced Data
                                Protection, and shared folders unless everyone in them has.
                            </p>
                            <p>
                                Sync.com, Tresorit, Filen, Internxt and MEGA keep files private but
                                have no family plan: each person pays for their own account.
                            </p>
                        </div>
                    </div>
                </section>

                <section
                    aria-labelledby="better-title"
                    className={cn(
                        container,
                        'grid items-start gap-8 py-14 lg:grid-cols-[5fr_7fr] lg:gap-16 lg:py-20',
                    )}
                >
                    <H2 id="better-title">When another plan is the better pick</H2>
                    <ul className="flex flex-col">
                        {[
                            `Everyone in the family uses an iPhone or a Mac and will turn on Advanced Data Protection. iCloud+ also backs up the phones and syncs photos, with nothing to install.`,
                            `Six people need up to ${proton.storage}, and you want mail, calendar and a password manager in the same private account. Proton Family does all of that.`,
                            `You want a folder on your computer that stays in sync. HushOS has iPhone and Android apps and the web, and no desktop app yet.`,
                        ].map((item) => (
                            <li
                                key={item}
                                className="border-b border-rule py-4 text-[17px] leading-[1.55] text-pretty first:pt-0 last:border-b-0"
                            >
                                {item}
                            </li>
                        ))}
                    </ul>
                </section>

                <section aria-labelledby="start-title" className="bg-muted">
                    <div
                        className={cn(
                            container,
                            'flex flex-col gap-5 py-14 lg:flex-row lg:items-center lg:justify-between lg:py-20',
                        )}
                    >
                        <div className="flex flex-col gap-3">
                            <H2 id="start-title">Start with one account</H2>
                            <p className="max-w-[40em] text-[17px] leading-[1.6] text-pretty">
                                Make your own account free, then start a family from it and invite
                                everyone. Each person keeps their own files and joins the family’s
                                folders.{' '}
                                <Link
                                    to="/blog/$slug"
                                    params={{ slug: 'family-plans' }}
                                    className="text-link"
                                >
                                    How a family plan works
                                </Link>
                                .
                            </p>
                        </div>
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                            <StartFree className="w-full sm:w-auto" />
                            <TextLink to="/pricing" className="max-sm:self-center">
                                See family plans
                            </TextLink>
                        </div>
                    </div>
                </section>

                <aside className={cn(container, 'flex flex-col gap-3 py-10 lg:py-14')}>
                    <h2 className="text-[15px] font-bold">Compared one by one</h2>
                    <ul className="flex flex-wrap gap-x-6 gap-y-2 text-[15px]">
                        {comparisons
                            .filter(
                                (entry) =>
                                    otherFamilyPlans.some((plan) => plan.vs === entry.slug) ||
                                    noFamilyPlan.some((plan) => plan.vs === entry.slug),
                            )
                            .map((entry) => (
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
                        Prices change. If something here is out of date,{' '}
                        <a
                            href="https://github.com/HushOS/HushOS/issues"
                            target="_blank"
                            rel="noreferrer"
                            className="text-link"
                        >
                            tell us on GitHub
                        </a>{' '}
                        and we will fix it.
                    </p>
                </aside>
            </main>
            <SiteFooter />
        </SitePage>
    );
}
