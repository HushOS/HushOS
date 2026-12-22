import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { cn } from 'cn';
import { ArrowRightIcon } from 'lucide-react';
import { useState } from 'react';
import { Beside } from '@/components/site/family/beside';
import { Seats } from '@/components/site/family/seats';
import { WhoSees } from '@/components/site/family/who-sees';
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
} from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { catalogueQueryOptions } from '@/lib/billing/billing';
import { familyOffers, familyTierName, yearlyFamilies } from '@/lib/billing/plans';
import { familyQuestions } from '@/lib/billing/pricing-faq';
import { formatMoney, formatQuota } from '@/lib/platform/format';
import { comparisons } from '@/lib/site/compare';
import { noFamilyPlan, otherFamilyPlans } from '@/lib/site/family-compare';
import { pageSocialMeta, publicOrigin } from '@/lib/site/social';
import { breadcrumbs, jsonLd, organization } from '@/lib/site/structured-data';

/*
 * HushOS for a family: how many seats and what they cost a year, who can see what, how a family
 * starts, and the same number of people on the plans others sell. Prices are the live catalogue's,
 * in US dollars, because the others' are. Servers that sell nothing (most self-hosted ones) have
 * no such page.
 */

const TITLE = 'Private cloud storage for a family';

const dollars = (cents: number) => formatMoney(cents, 'usd');

export const Route = createFileRoute('/family-cloud-storage')({
    loader: async ({ context }) => {
        // The links to this page ask the same of the catalogue (familyPageExists).
        const catalogue = await context.queryClient.ensureQueryData(catalogueQueryOptions);
        const families = catalogue.enabled ? yearlyFamilies(catalogue.families) : [];
        if (!families.length) throw notFound();
        return {
            origin: publicOrigin(),
            families,
            questions: familyQuestions(familyOffers(catalogue, 'year', 'usd')),
        };
    },
    head: ({ loaderData }) => {
        if (!loaderData) return {};
        const { origin, families } = loaderData;
        const { maxMembers } = families[0]!.plan;
        const title = `Private family cloud storage for up to ${maxMembers} people: prices`;
        const description =
            'What private storage costs a family, compared: HushOS, Proton, iCloud+ and Microsoft. How many people fit, who can open the files, and what each of you pays.';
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
    component: FamilyPage,
});

/* What the questions on Pricing leave out, for someone deciding for a whole family. */
const alsoAsked = [
    {
        q: 'What happens to a plan I already pay for?',
        a: 'When you’re let into a family that has a plan, your own plan ends and the days you paid for but won’t use are refunded. The join page tells you this before you accept.',
    },
    {
        q: 'What about my computer?',
        a: 'On a computer, HushOS runs in the browser. There is no desktop app yet, so there’s no folder on it that stays in sync by itself.',
    },
];

const starts = [
    {
        title: 'Name it and choose a plan',
        text: 'Make your own account first. It’s free. Then open Family on the web, give it a name and pick the plan.',
    },
    {
        title: 'Invite people by email',
        text: 'They have seven days to accept, and make an account if they don’t have one.',
    },
    {
        title: 'Let them in',
        text: 'One press, and the family folders are theirs too. No codes to read out, and nothing to explain to your dad over the phone.',
    },
];

function FamilyPage() {
    const { families, questions } = Route.useLoaderData();
    const [people, setPeople] = useState(8);
    const first = families[0]!;
    const proton = otherFamilyPlans.find(({ plan }) => plan === 'Proton Family')!;
    const cost = {
        q: 'What does a private family plan cost?',
        a: `A family plan where nobody but your family can open the files costs ${dollars(first.price.base)} a year at HushOS, for ${first.plan.includedMembers} people and ${formatQuota(first.plan.quotaBytes)}. Each person more is ${dollars(first.price.perMember)} a year, up to ${first.plan.maxMembers}. Proton Family, the other plan here that keeps files private by default, is ${dollars(proton.perYear)} a year for up to ${proton.people} people and ${proton.storage}.`,
    };
    return (
        <SitePage identity="family">
            <SiteHeader />
            <main className="flex-1 text-[17px] leading-[1.6]">
                <div className="id-band pt-9 pb-10 sm:pt-16 sm:pb-18">
                    <div className={container}>
                        <H1 className="text-[43px] leading-[1.02] lg:text-[72px] lg:leading-[1.02]">
                            Share the storage, not the diary.
                        </H1>
                        <p className="mt-4.5 max-w-[34em] text-lg leading-normal text-pretty sm:text-[21px]">
                            One private drive for the whole family. Folders you all open, and a
                            place of your own that nobody else can, not even whoever pays.
                        </p>
                        <Seats families={families} people={people} onPeople={setPeople} />
                    </div>
                </div>

                <WhoSees />

                <section className={cn(section, 'bg-muted')}>
                    <div
                        className={cn(
                            container,
                            'grid items-center gap-x-18 gap-y-10 md:grid-cols-[7fr_5fr]',
                        )}
                    >
                        <Shot
                            name="family-folders"
                            alt="The Lindqvist family’s folders in a browser: Car, Family, Household, Lisbon 2026, School, Summer house and Vaccination cards."
                            width={2560}
                            height={1600}
                            sizes="(min-width: 72rem) 37rem, (min-width: 48rem) 54vw, 100vw"
                        />
                        <div className="max-md:row-start-1">
                            <H2 className={sectionHeading}>
                                One folder for the lease, the vaccination cards and Lisbon.
                            </H2>
                            <p className="mt-5 text-pretty text-muted-foreground">
                                Everyone in the family can open the family folders, on the web,
                                iPhone and Android, and so can whoever joins next year. Your own
                                files stay in My files. Move something across whenever you like.
                            </p>
                            <p className="mt-4 text-pretty text-muted-foreground">
                                When someone leaves, their own files go with them, and the locks on
                                the family folders are changed.
                            </p>
                        </div>
                    </div>
                </section>

                <section className={section}>
                    <div className={container}>
                        <H2 className={sectionHeading}>How a family starts</H2>
                        <ol className="mt-8 grid gap-x-12 gap-y-6.5 md:grid-cols-3">
                            {starts.map(({ title, text }) => (
                                <li key={title}>
                                    <h3 className="mb-2 text-[21px] leading-snug font-bold">
                                        {title}
                                    </h3>
                                    <p className="text-pretty text-muted-foreground">{text}</p>
                                </li>
                            ))}
                        </ol>
                        <Link
                            to="/blog/$slug"
                            params={{ slug: 'family-plans' }}
                            className="mt-7 inline-flex min-h-8 items-center gap-1.5 font-semibold text-primary underline-offset-4 hover:underline pointer-coarse:min-h-11"
                        >
                            More about family plans, in the blog
                            <ArrowRightIcon
                                className="size-4"
                                strokeWidth={2.3}
                                aria-hidden="true"
                            />
                        </Link>
                    </div>
                </section>

                <Beside families={families} people={people} />

                <section className={section}>
                    <div className={cn(container, sectionColumns)}>
                        <H2 className={sectionHeading}>Questions families ask</H2>
                        <Faq items={[...questions, ...alsoAsked, cost]} />
                    </div>
                </section>

                <LastCall title="Start with one account.">
                    Make your own free, then start a family from it and invite everyone.
                </LastCall>

                <nav
                    aria-label="Compared one by one"
                    className={cn(container, 'pb-12 text-[15px]')}
                >
                    <ul className="flex flex-wrap gap-x-4 pointer-coarse:[&_a]:min-h-11">
                        <li className="flex min-h-8 items-center font-bold" aria-hidden="true">
                            Compared one by one:
                        </li>
                        {comparisons
                            .filter(({ slug }) =>
                                [...otherFamilyPlans, ...noFamilyPlan].some(
                                    ({ vs }) => vs === slug,
                                ),
                            )
                            .map(({ slug, name }) => (
                                <li key={slug} className="flex">
                                    <Link
                                        to="/vs/$slug"
                                        params={{ slug }}
                                        className="inline-flex min-h-8 items-center text-link"
                                    >
                                        vs {name}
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
