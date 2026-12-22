import { publicOrigin, publicSocialMeta } from '@/lib/site/social';
import { application, jsonLd, organization } from '@/lib/site/structured-data';
import { Await, createFileRoute, Link } from '@tanstack/react-router';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { CheckIcon, CopyIcon } from 'lucide-react';
import { Suspense, useEffect, useState } from 'react';
import { preload } from 'react-dom';
import { OneLease } from '@/components/site/home/lease';
import { Line } from '@/components/site/home/line';
import { PhoneShot, Shot } from '@/components/site/screenshot';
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
    TextLink,
} from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { StoreLinks } from '@/components/site/store-links';
import { Button } from '@/components/ui/button';
import { catalogueQueryOptions, quoteStartingPrice } from '@/lib/billing/billing';
import type { HomeQuote, StartingPrice } from '@/lib/billing/home-quote';
import { moneyFontLinks } from '@/lib/platform/fonts';
import { formatSpace } from '@/lib/platform/format';

/* The price line's box, the same while it loads: two lines on a phone, where it wraps, one above. */
const PRICE_LINE = 'min-h-[3em] text-base leading-normal sm:min-h-[1.5em]';

/* The questions as structured data, for answer engines; streamed in with the price. */
function FaqData({ price }: { price: string | null | undefined }) {
    const json = JSON.stringify({
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: faqFor(price).map(({ q, a }) => ({
            '@type': 'Question',
            name: q,
            acceptedAnswer: { '@type': 'Answer', text: a },
        })),
    }).replace(/</g, '\\u003c');
    return <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: json }} />;
}

/*
 * The catalogue the server read for the quote, into the browser's cache when it has none yet, as
 * of when the server read it: going on to /pricing then asks for nothing again, and a catalogue
 * the browser already has is never made to look fresher than it is.
 */
function SeedCatalogue({ quote }: { quote: HomeQuote }) {
    const queryClient = useQueryClient();
    useEffect(() => {
        if (queryClient.getQueryData(catalogueQueryOptions.queryKey)) return;
        queryClient.setQueryData(catalogueQueryOptions.queryKey, quote.catalogue, {
            updatedAt: quote.readAt,
        });
    }, [queryClient, quote]);
    return null;
}

import { cue } from '@/lib/platform/sounds';

const commands = [
    'git clone https://github.com/HushOS/HushOS',
    'cd HushOS',
    'cp .env.production.example .env',
    'docker compose up -d --build',
];

const phones = ['ios', 'android'] as const;
const moreLink = 'mt-5 min-h-8 text-[17px] pointer-coarse:min-h-11';

/* Copies the commands as one block; the icon answers for a moment. */
function CopyCommands() {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 1_800);
        return () => window.clearTimeout(timer);
    }, [copied]);
    return (
        <Button
            variant="ghost"
            size="sm"
            aria-label="Copy the commands"
            aria-live="polite"
            onClick={() => {
                navigator.clipboard.writeText(`${commands.join('\n')}\n`).then(
                    () => {
                        cue('success', { volume: 0.4 });
                        setCopied(true);
                    },
                    () => cue('error'),
                );
            }}
        >
            {copied ? (
                <CheckIcon className="text-success" aria-hidden="true" />
            ) : (
                <CopyIcon aria-hidden="true" />
            )}
            {copied ? 'Copied' : 'Copy'}
        </Button>
    );
}

/*
 * The front page, written for someone who has never thought about encryption
 * and does not want to. One promise, a folder to see it in from both sides, what we
 * do know, the way a file goes, and then the drive itself, the family, the phones, the
 * self-hosting door and the questions people ask. The cryptography is one click away, on
 * the security page, for the people who want it.
 */

/* The questions, the cost one with the price line when the server sells plans. */
const COST_QUESTION = 'What does it cost?';
const READ_QUESTION = 'Can the people running HushOS see my files?';
const FAMILY_QUESTION = 'Can my family share a plan?';

/* The cost answer, led by the price line when there is one. */
function costAnswer(price: string | null | undefined) {
    const plain = faq.find((item) => item.q === COST_QUESTION)!.a;
    return price ? `${price} ${plain.replace('It starts free, and inviting', 'Inviting')}` : plain;
}

/* Two answers lead on to the pages that say more, on screen only: the structured data is words. */
function withLinks({ q, a }: (typeof faq)[number], familiesSold: boolean) {
    if (q === READ_QUESTION)
        return (
            <>
                {a} See how that differs from{' '}
                <Link to="/vs/$slug" params={{ slug: 'google-drive' }} className="text-link">
                    Google Drive
                </Link>{' '}
                and{' '}
                <Link to="/vs/$slug" params={{ slug: 'proton-drive' }} className="text-link">
                    Proton Drive
                </Link>
                .
            </>
        );
    // The family page exists only where this server sells family plans.
    if (q === FAMILY_QUESTION && familiesSold)
        return (
            <>
                {a}{' '}
                <Link to="/family-cloud-storage" className="text-link">
                    Family plans compared
                </Link>
                .
            </>
        );
    return a;
}

const faqFor = (price: string | null | undefined) =>
    faq.map((item) => (item.q === COST_QUESTION ? { ...item, a: costAnswer(price) } : item));

const faq = [
    {
        q: 'Do I need to understand encryption to use this?',
        a: 'No. You sign up with an email and a password, and everything else happens for you. The one extra step is saving a 24-word recovery phrase. That phrase gets you back in if you ever forget your password.',
    },
    {
        q: 'What happens if I forget my password?',
        a: 'You set a new one with your recovery kit and a link we email you. Your files stay exactly as they were. Without the kit nobody can get in, including us, which is why we ask you to keep it somewhere safe.',
    },
    {
        q: READ_QUESTION,
        a: 'No. Your files and their names are locked on your device before they’re uploaded. What we can see is your email, roughly how much space you use, when things are saved, and which accounts you share with. If someone who can open an item reports it, we can open that item too: its name and what’s in it.',
    },
    {
        q: 'Can I share with people who don’t use HushOS?',
        a: 'Yes. Make a link and anyone with it can open the file or folder in their browser, with no account. Add a password or an end date if you like, and turn the link off whenever you want.',
    },
    {
        q: 'Does it work on my phone?',
        a: 'Yes. There are HushOS apps for iPhone and Android, with the same folders, sharing and family folders, files kept on the phone to open without a connection, and Scan document to turn paper into a PDF. Your files are the same everywhere.',
    },
    {
        q: 'Can my team use it?',
        a: 'Yes, today: share a folder with each person, as someone who can view or someone who can edit. HushOS for companies, with folders the company owns, admins and one bill, is planned for later.',
    },
    {
        q: FAMILY_QUESTION,
        a: 'Yes, at hushos.com. Up to 20 people share one plan’s storage, for their own files and the family’s folders. Everyone’s own files stay private to them, even from the person who pays. A server someone runs themselves may not offer family plans.',
    },
    {
        q: 'Can I add a second step to signing in?',
        a: 'Yes. After your password, HushOS can ask for a passkey or security key, a code from an authenticator app, or an approval on another device you’re signed in on. Backup codes and your recovery phrase work too.',
    },
    {
        q: 'Why should I care if I have nothing to hide?',
        a: 'Because it isn’t about hiding. Your files are your medical letters, your children’s photos, your lease, your half-written plans. Privacy just means those things stay yours.',
    },
    {
        q: COST_QUESTION,
        a: 'It starts free, and inviting a friend gives you both more space. Paid plans add space, and family plans share it with up to 20 people; every plan is protected the same way. You can also run HushOS on your own server for free.',
    },
];

/* What the product is like, then facts a person can check. */
const facts = [
    {
        title: 'It opens things.',
        body: 'Photos, PDFs, video and Office files open right there. You can edit text, tables, photos and PDF pages without leaving.',
    },
    {
        title: 'It’s on every screen.',
        body: 'In a browser and in the apps for iPhone and Android, the same everywhere.',
    },
    {
        title: 'It forgives you.',
        body: 'Deleted things wait in the trash for 30 days, and replacing a file keeps the one before.',
    },
    {
        title: 'It says who can open what.',
        body: 'Only you, the people you chose, or anyone with the link. Stop sharing, and it stops opening for them.',
    },
    {
        title: 'It’s kept in the EU.',
        body: 'The service we run keeps its servers and your files there.',
    },
    {
        title: 'It’s open.',
        body: 'The app and the server are open source under the AGPL. Anyone can read how it works, and anyone can run their own.',
    },
];

const known = [
    { what: 'Your email address.', text: 'It’s how you sign in and how we reach you.' },
    {
        what: 'Roughly how much you keep, and when you save it.',
        text: 'Each file’s size is rounded up before it reaches us.',
    },
    { what: 'Which accounts you share with.', text: 'That you share, not what.' },
    {
        what: 'Never a file name, a folder name, or what’s inside.',
        text: 'Unless someone who can open it reports it. And never your password: signing in proves you know it without sending it.',
    },
];

export const Route = createFileRoute('/')({
    // The price is streamed, not awaited: the page is sent at once and the line follows when the
    // catalogue answers (search engines, which get the finished page, see it in place).
    loader: ({ context }) => ({
        origin: publicOrigin(),
        free: context.billingEnabled ? formatSpace(context.freeQuotaBytes) : null,
        families: context.familiesSold,
        stores: [context.appStoreUrl, context.playStoreUrl],
        price: context.billingEnabled
            ? quoteStartingPrice(context.queryClient)
            : Promise.resolve<HomeQuote | null>(null),
    }),
    headers: () => ({ 'Cache-Control': 'private, no-store', Vary: 'Cookie' }),
    head: ({ loaderData }) =>
        loaderData
            ? {
                  meta: publicSocialMeta(loaderData),
                  links: [{ rel: 'canonical', href: loaderData.origin }],
                  // The FAQ's structured data streams in with the price (FaqData), below.
                  scripts: [
                      jsonLd(
                          organization(loaderData.origin),
                          {
                              '@type': 'WebSite',
                              '@id': `${loaderData.origin}/#website`,
                              url: loaderData.origin,
                              name: 'HushOS',
                              publisher: { '@id': `${loaderData.origin}/#organization` },
                          },
                          application(loaderData.origin, {
                              stores: loaderData.stores,
                              offers: {
                                  '@type': 'Offer',
                                  price: '0',
                                  priceCurrency: 'USD',
                                  url: `${loaderData.origin}/register`,
                              },
                          }),
                      ),
                  ],
              }
            : {},
    component: LandingPage,
});

function LandingPage() {
    const { billingEnabled, familiesSold, playStoreUrl, appStoreUrl } = Route.useRouteContext();
    const { price } = Route.useLoaderData();
    return (
        <SitePage identity="home">
            <SiteHeader />
            <main className="flex-1 text-[17px] leading-[1.6]">
                <div className="id-band pt-9 pb-10 sm:pt-15">
                    <div className={container}>
                        <H1 className="text-[43px] leading-[1.02] lg:text-[72px] lg:leading-[1.02]">
                            Nobody else can look inside.
                        </H1>
                        <p className="mt-5 max-w-[34em] text-lg leading-normal text-pretty sm:text-[21px]">
                            HushOS is a drive for your photos, your papers and the folders you
                            share. It locks everything on your phone or computer first. See for
                            yourself what’s left for us.
                        </p>
                        <div className="mt-6.5 flex flex-wrap items-center gap-x-5 gap-y-3">
                            <StartFree className="max-sm:w-full" />
                            {/*
                             * What it costs, in one line, streamed in when the catalogue answers. Its
                             * own boundary: Await makes one only with a truthy fallback, and without it
                             * a pending price would hold back the whole page. The line's height is kept
                             * while it loads, so a late price moves nothing.
                             */}
                            <Suspense
                                fallback={
                                    billingEnabled ? (
                                        <p aria-hidden="true" className={PRICE_LINE} />
                                    ) : null
                                }
                            >
                                <Await promise={price}>
                                    {(quote) =>
                                        quote ? (
                                            <>
                                                {quote.price && <PriceLine price={quote.price} />}
                                                <SeedCatalogue quote={quote} />
                                            </>
                                        ) : null
                                    }
                                </Await>
                            </Suspense>
                        </div>
                    </div>
                </div>

                {/* The band runs on behind the window and stops short of its foot, so the window stands on the page. */}
                <div className="relative">
                    <div
                        aria-hidden="true"
                        className="id-band absolute inset-x-0 top-0 bottom-72 md:bottom-68"
                    />
                    <div className={cn(container, 'relative')}>
                        <Line />
                    </div>
                </div>

                <section aria-labelledby="known-title" className={section}>
                    <div className={cn(container, sectionColumns)}>
                        <div>
                            <H2 id="known-title" className={sectionHeading}>
                                What we do know.
                            </H2>
                            <p className="mt-4.5 text-pretty text-muted-foreground">
                                Any service that says “nothing” is leaving something out. This is
                                ours.{' '}
                                <Link to="/security" hash="sees" className="text-link">
                                    The full list
                                </Link>
                            </p>
                        </div>
                        <ul className="grid gap-5.5">
                            {known.map(({ what, text }) => (
                                <li key={what} className="text-pretty">
                                    <b className="font-bold">{what}</b>{' '}
                                    <span className="text-muted-foreground">{text}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                </section>

                <OneLease />

                <section aria-labelledby="drive-title" className={cn(section, 'bg-muted')}>
                    <div className={container}>
                        <H2 id="drive-title" className={sectionHeading}>
                            After that, it’s just a drive.
                        </H2>
                        <ul className="mt-9 gap-x-16 md:columns-2">
                            {facts.map(({ title, body }) => (
                                <li
                                    key={title}
                                    className="break-inside-avoid pb-5.5 text-lg text-pretty"
                                >
                                    <b className="font-bold">{title}</b>{' '}
                                    <span className="text-muted-foreground">{body}</span>
                                </li>
                            ))}
                        </ul>
                        <Shot
                            name="share"
                            alt="The Share dialog, Who can open this?: Jonas can view the Holidays folder, and a link lets anyone with it view."
                            width={2560}
                            height={2080}
                            sizes="(min-width: 72rem) 68rem, 100vw"
                            className="mt-7 block"
                        />
                    </div>
                </section>

                {familiesSold && (
                    <section aria-labelledby="family-title" className={section}>
                        <div
                            className={cn(
                                container,
                                'grid items-center gap-x-18 gap-y-8 md:grid-cols-[7fr_5fr]',
                            )}
                        >
                            <Shot
                                name="family-folders"
                                alt="The Lindqvist family’s folders in a browser: Car, Family, Household, Lisbon 2026, School, Summer house and Vaccination cards."
                                width={2560}
                                height={1600}
                                sizes="(min-width: 72rem) 37rem, (min-width: 48rem) 54vw, 100vw"
                            />
                            <div>
                                <H2 id="family-title" className={sectionHeading}>
                                    Share the storage, not the diary.
                                </H2>
                                <p className="mt-4.5 text-pretty text-muted-foreground">
                                    Up to 20 people on one plan, with folders everyone can open.
                                    Your own files stay yours, even from whoever pays.
                                </p>
                                <TextLink to="/family-cloud-storage" className={moreLink}>
                                    HushOS for a family
                                </TextLink>
                            </div>
                        </div>
                    </section>
                )}

                {/*
                 * The phone apps, only where this server names their store listings (StoreLinks). The
                 * phones are cut off where the band below begins, so they stand on it.
                 */}
                {(playStoreUrl || appStoreUrl) && (
                    <section
                        aria-labelledby="apps-title"
                        className={cn('pt-15 sm:pt-24', familiesSold && 'pt-0 sm:pt-0')}
                    >
                        <div
                            className={cn(
                                container,
                                'grid items-end gap-x-14 gap-y-9 md:grid-cols-[5fr_6fr]',
                            )}
                        >
                            <div className="md:self-center md:pb-24">
                                <H2 id="apps-title" className={sectionHeading}>
                                    On your phone, too.
                                </H2>
                                <p className="mt-4.5 text-pretty text-muted-foreground">
                                    The same folders, sharing, links and families. Keep a file on
                                    the phone and it opens without a connection. Point the camera at
                                    paper and it files a PDF.
                                </p>
                                <StoreLinks className="mt-5" />
                                <TextLink to="/apps" className={moreLink}>
                                    What the apps do
                                </TextLink>
                            </div>
                            <div className="flex h-78 justify-center max-[360px]:h-68 gap-4 overflow-hidden pt-2 sm:gap-7 lg:h-[460px]">
                                {phones.map((platform) => (
                                    <PhoneShot
                                        key={platform}
                                        platform={platform}
                                        screen="home"
                                        crop
                                        sizes="(min-width: 64rem) 16rem, 45vw"
                                        alt="Home: search, the files kept on this phone, and recent folders and files with their tags"
                                        className="w-[47%] max-w-62.5 self-start"
                                    />
                                ))}
                            </div>
                        </div>
                    </section>
                )}

                <section aria-labelledby="self-host-title" className={cn(section, 'bg-muted')}>
                    <div className={cn(container, sectionColumns, 'items-center')}>
                        <div>
                            <H2 id="self-host-title" className={sectionHeading}>
                                Or run it yourself, for free.
                            </H2>
                            <p className="mt-4.5 text-pretty text-muted-foreground">
                                The same HushOS that runs here can run on a machine you control, for
                                you, your family or your team. Four commands, and a guide that walks
                                through each one.
                            </p>
                            <TextLink
                                href="https://github.com/HushOS/HushOS/blob/main/docs/self-hosting.md"
                                className={moreLink}
                            >
                                Read the self-hosting guide
                            </TextLink>
                        </div>
                        <div className="relative min-w-0 rounded-[14px] border border-rule bg-card">
                            <span className="absolute top-2 right-2">
                                <CopyCommands />
                            </span>
                            {/* A focusable region, so a keyboard can scroll the long line on a phone. */}
                            <pre
                                // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex
                                tabIndex={0}
                                aria-label="The four commands"
                                className="overflow-x-auto px-5.5 pt-11 pb-4.5 font-mono text-sm leading-[2] outline-none focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                            >
                                <code>{commands.join('\n')}</code>
                            </pre>
                        </div>
                    </div>
                </section>

                <section aria-labelledby="faq-title" className={section}>
                    <div className={cn(container, sectionColumns)}>
                        <H2 id="faq-title" className={sectionHeading}>
                            Questions people ask
                        </H2>
                        {/* One FAQ throughout: only the cost answer and the structured data stream. */}
                        <Faq
                            items={faq.map((item) =>
                                item.q === COST_QUESTION
                                    ? {
                                          ...item,
                                          a: (
                                              <Suspense fallback={item.a}>
                                                  <Await promise={price}>
                                                      {(quote) => costAnswer(quote?.price?.line)}
                                                  </Await>
                                              </Suspense>
                                          ),
                                      }
                                    : { ...item, a: withLinks(item, familiesSold) },
                            )}
                        />
                        <Suspense fallback={null}>
                            <Await promise={price}>
                                {(quote) => <FaqData price={quote?.price?.line} />}
                            </Await>
                        </Suspense>
                    </div>
                </section>

                <LastCall title="Try it with your own files.">
                    {billingEnabled
                        ? 'Free to start, no card needed. Pay only if you want more room.'
                        : 'Make an account and drop your first files in.'}
                </LastCall>
            </main>
            <SiteFooter />
        </SitePage>
    );
}

/* The hero's price line. Its currency glyph (₹, say) is preloaded as on /pricing. */
function PriceLine({ price }: { price: StartingPrice }) {
    for (const link of moneyFontLinks(price.currency))
        preload(link.href, { as: 'font', type: link.type, crossOrigin: link.crossOrigin });
    return (
        <p className={cn(PRICE_LINE, 'text-foreground')}>
            {price.paid}{' '}
            <Link
                to="/pricing"
                className="font-semibold text-primary underline underline-offset-4 hover:text-primary-hover"
            >
                See plans
            </Link>
        </p>
    );
}
