import { publicOrigin, publicSocialMeta } from '@/lib/site/social';
import { application, jsonLd, organization } from '@/lib/site/structured-data';
import { Await, createFileRoute, Link } from '@tanstack/react-router';
import { type QueryClient, useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { ArrowRightIcon, CheckIcon, CopyIcon } from 'lucide-react';
import { Suspense, useEffect, useState } from 'react';
import { preload } from 'react-dom';
import { DitherGradient } from '@/components/dither-kit/gradient';
import { Cover } from '@/components/site/cover';
import { LockStory } from '@/components/site/lock-story';
import { Scramble } from '@/components/site/scramble';
import { PhoneShot, Phones, Shot } from '@/components/site/screenshot';
import {
    container,
    Faq,
    H1,
    H2,
    Lede,
    SitePage,
    StartFree,
    TextLink,
} from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { StoreLinks } from '@/components/site/store-links';
import { Button } from '@/components/ui/button';
import { formatDate, posts } from '@/lib/site/content';
import {
    catalogueQueryOptions,
    getLocaleHintServerFn,
    localeHintQueryOptions,
    readCatalogue,
} from '@/lib/billing/billing';
import { createIsomorphicFn } from '@tanstack/react-start';
import { type HomeQuote, quoteWithin, type StartingPrice } from '@/lib/billing/home-quote';
import { moneyFontLinks } from '@/lib/platform/fonts';
import { formatSpace } from '@/lib/platform/format';

/* The price line's box, the same while it loads: two lines on a phone, where it wraps, one above. */
const PRICE_LINE = 'min-h-[3em] text-[15px] leading-normal sm:min-h-[1.5em]';

/* How long the price line may take before it is left out; the rest of the page never waits. */
const PRICE_WAIT_MS = 1_500;

/*
 * The catalogue for the quote. On the server it is read directly, not through the query cache:
 * a query still pending at the deadline would be dehydrated, and the server would wait on it
 * before finishing the page. In the browser the cache is reused, so coming back from /pricing
 * asks for nothing again.
 */
const catalogueForQuote = createIsomorphicFn()
    .server((_queryClient: QueryClient) => readCatalogue())
    .client((queryClient: QueryClient) => queryClient.ensureQueryData(catalogueQueryOptions));

/* The visitor's locale for the quote, kept out of the query cache on the server for the same reason. */
const hintForQuote = createIsomorphicFn()
    .server((_queryClient: QueryClient) => getLocaleHintServerFn())
    .client((queryClient: QueryClient) => queryClient.ensureQueryData(localeHintQueryOptions));

const quoteStartingPrice = (queryClient: QueryClient) =>
    quoteWithin(
        {
            catalogue: () => catalogueForQuote(queryClient),
            hint: () => hintForQuote(queryClient),
        },
        PRICE_WAIT_MS,
    );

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

/* Which apps the listings name, in the badges' order: "The iPhone and Android apps are on the App Store and Google Play". */
function appsWhere(play: string | null, apple: string | null) {
    if (play && apple) return 'The iPhone and Android apps are on the App Store and Google Play';
    return apple ? 'The iPhone app is on the App Store' : 'The Android app is on Google Play';
}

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
 * and does not want to. One promise, the product itself, three facts a person
 * can check, four steps, the self-hosting door, the questions people ask, and
 * the same single action again. The cryptography is one click away, on the
 * security page, for the people who want it.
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
        a: 'No. Your files and their names are locked on your device before they are uploaded, and only your devices hold the keys. What we can see is your email, how much space you use, and when.',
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
        a: 'Because it isn’t about hiding. Your files are your medical letters, your children’s photos, your lease, your half-written plans. When a service can read them, they get read: by systems that sort and profile you, by whoever breaks in, by models trained on whatever they can reach. Privacy just means those things stay yours.',
    },
    {
        q: COST_QUESTION,
        a: 'It starts free, and inviting a friend gives you both more space. Paid plans add space, and family plans share it with up to 20 people; every plan is protected the same way. You can also run HushOS on your own server for free.',
    },
];

/* What the product is like, then three facts a person can check: one grid of six. */
const facts = [
    {
        title: 'On every screen',
        art: { word: 'WEB', tone: 'quiet' as const },
        body: 'Your drive in a browser and in the apps for iPhone and Android, the same everywhere.',
    },
    {
        title: 'Opens right there',
        art: { word: 'PDF', tone: 'quiet' as const },
        body: 'Photos, PDFs, video and Office files open right there in HushOS, and text, tables and images can be edited there too.',
    },
    {
        title: 'Nothing lost by accident',
        art: { word: '30', tone: 'quiet' as const },
        body: 'Deleted things wait in the trash for 30 days, and replacing a file keeps the one before.',
    },
    {
        title: 'You can see who has access',
        art: { word: 'WHO', tone: 'quiet' as const },
        body: 'Every file and folder says who can open it: only you, the people you chose, or anyone with the link. Stop sharing, and what you shared stops opening for them.',
    },
    {
        title: 'Kept in the EU',
        art: { word: 'EU', tone: 'quiet' as const },
        body: 'The service we run keeps its servers and your files in the European Union. Or run HushOS yourself and keep it wherever you like.',
    },
    {
        title: 'Open for anyone to check',
        art: { word: 'AGPL', tone: 'quiet' as const },
        body: 'All of HushOS is open source under the AGPL: the app and the server. Anyone can read how it works, and anyone can run their own.',
    },
];

const steps = [
    {
        title: 'You add a file',
        body: 'Your phone or computer locks it before it goes anywhere. The key to that lock is made on your device and stays with you.',
    },
    {
        title: 'We keep it',
        body: 'What reaches us is scrambled. We can store it and hand it back, but we can’t open it, and neither can anyone who breaks in.',
    },
    {
        title: 'You open it, or someone you chose does',
        body: 'It is unlocked on the screen in front of you and nowhere else. Sharing gives that one person their own key, from your device to theirs.',
    },
    {
        title: 'If you forget your password',
        body: 'The recovery kit you saved when you signed up gets you back in. Without it nobody can, including us. That is the one trade for real privacy.',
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
    const latest = posts[0];
    return (
        <SitePage identity="home">
            <SiteHeader />
            <main className="flex-1">
                {/*
                 * The band of Hush blue runs behind the hero and the top half of the screenshots,
                 * which overlap its edge; the headline scrambles and settles when pointed at.
                 */}
                <div className="id-band relative overflow-hidden pb-24 md:pb-48 lg:pb-64">
                    {/* dither-kit's ordered-dither wash, rising lighter from the band's foot. */}
                    <DitherGradient
                        from={227}
                        direction="up"
                        cell={4}
                        opacity={0.45}
                        // The band's lower part, behind the screenshots; on phones it reaches the copy, which still reads at 7:1.
                        className="id-wash pointer-events-none top-[45%]"
                    />
                    <section className={cn(container, 'relative pt-10 pb-10 lg:pt-20 lg:pb-16')}>
                        <div className="flex max-w-[900px] flex-col gap-6">
                            {/* A plain link, not a pill: the announcement is news, not a badge. */}
                            <Link
                                to="/blog/$slug"
                                params={{ slug: 'phone-apps' }}
                                className="inline-flex w-fit items-center gap-1.5 text-[15px] font-semibold text-primary underline-offset-4 hover:text-primary-hover hover:underline"
                            >
                                Now on iPhone and Android
                                <ArrowRightIcon className="size-4 shrink-0" aria-hidden="true" />
                            </Link>
                            <H1>
                                <Scramble text="Nobody else can look inside." />
                            </H1>
                            {/* Full ink on the band and a short measure: muted text loses to the wash. */}
                            <Lede className="max-w-[34em] text-foreground">
                                HushOS Drive works like the drive you already use, except everything
                                is locked on your device first. We can’t open it. Neither can anyone
                                else.
                            </Lede>
                            <div className="flex flex-col gap-3 pt-2 sm:flex-row sm:items-center">
                                <StartFree className="w-full sm:w-auto" />
                                {billingEnabled && (
                                    <TextLink to="/teams" className="max-sm:self-center">
                                        HushOS for your team
                                    </TextLink>
                                )}
                            </div>
                            {/* What it costs, in one line, streamed in when the catalogue answers. */}
                            {/* Its own boundary: Await makes one only with a truthy fallback, and
                                without it a pending price would hold back the whole page. */}
                            {/* The line's height is kept while it loads, so a late price moves nothing. */}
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
                    </section>
                </div>

                {/* The screenshots ride up over the band's foot, so the band frames them. */}
                <section
                    aria-label="What it looks like"
                    className={cn(container, 'relative -mt-20 md:-mt-40 lg:-mt-56')}
                >
                    <figure className="relative flex flex-col gap-4">
                        {/*
                         * The same folder in the browser and in the two phone apps. The iPhone stands
                         * over the browser's sidebar; the Android phone beside it, overlapping only the
                         * window's margin, so no photo in the grid is hidden.
                         */}
                        <div className="relative max-md:hidden md:pr-[15.5%] md:pb-14 md:pl-20">
                            <Shot
                                name="drive-grid"
                                priority
                                width={2560}
                                height={1600}
                                sizes="(min-width: 72rem) 62rem, 88vw"
                                className="block overflow-hidden rounded-xl border border-rule shadow-lg"
                                alt="The Lisbon 2026 folder in a browser: twelve photos as a grid, with Jonas’s avatar and a link icon beside its name for who can open it."
                            />
                            <Phones
                                screen="folder"
                                sizes="12rem"
                                priority
                                alt="The same folder of photos as a grid, and who can open it"
                                className="absolute inset-x-0 bottom-0 flex items-end justify-between"
                                phoneClassName="w-[17%] max-w-52"
                            />
                        </div>
                        <div className="flex justify-center rounded-xl bg-muted px-4 py-6 md:hidden">
                            <Phones
                                screen="folder"
                                sizes="10rem"
                                priority
                                alt="The same folder of photos as a grid, and who can open it"
                                phoneClassName="w-[44%] max-w-48"
                            />
                        </div>
                    </figure>
                </section>

                <section className={cn(container, 'py-14 lg:py-24')}>
                    <div className="grid gap-8 lg:grid-cols-3 lg:gap-x-12 lg:gap-y-14">
                        {facts.map((fact) => (
                            <div key={fact.title} className="flex flex-col gap-2">
                                {/* Each fact is a quiet cover: its word in dots, in the page's own fill. */}
                                <div className="cover-wipe mb-3 overflow-hidden rounded-md">
                                    <Cover
                                        word={fact.art.word}
                                        tone={fact.art.tone}
                                        seed={fact.title}
                                        cols={40}
                                        rows={12}
                                        dither
                                    />
                                </div>
                                <h2 className="text-xl leading-snug font-bold text-balance">
                                    {fact.title}
                                </h2>
                                <p className="text-base leading-[1.6] text-pretty text-muted-foreground">
                                    {fact.body}
                                </p>
                            </div>
                        ))}
                    </div>
                </section>

                {/*
                 * The phone apps, only where this server names their store listings (StoreLinks): the
                 * words and the links in one column, and the Android app's own Home beside them, cut
                 * off where the band below begins, so the phone stands on it.
                 */}
                {(playStoreUrl || appStoreUrl) && (
                    <section
                        aria-labelledby="apps-title"
                        className={cn(
                            container,
                            'grid gap-10 lg:grid-cols-[6fr_5fr] lg:items-end lg:gap-16',
                        )}
                    >
                        <div className="flex flex-col gap-4 lg:self-center lg:pb-16">
                            <H2 id="apps-title">On your phone, too.</H2>
                            <p className="max-w-[29.2em] text-[17px] leading-[1.6] text-muted-foreground">
                                {appsWhere(playStoreUrl, appStoreUrl)}, with the same folders,
                                sharing, links and families, files kept on the phone to open without
                                a connection, and paper scanned straight to a PDF.
                            </p>
                            <StoreLinks className="pt-2" />
                        </div>
                        <div className="flex h-72 justify-center overflow-hidden px-6 pt-2 sm:h-80 lg:h-[23rem]">
                            <PhoneShot
                                platform="android"
                                screen="home"
                                crop
                                sizes="(min-width: 64rem) 17rem, 15rem"
                                alt="Home: search, the files kept on this phone, and recent folders and files with their tags"
                                className="w-60 self-start lg:w-68"
                            />
                        </div>
                    </section>
                )}

                <section aria-labelledby="how-title" className="bg-muted/60">
                    <div className={cn(container, 'py-14 lg:py-24')}>
                        <LockStory steps={steps}>
                            <H2 id="how-title">How it works</H2>
                            <p className="max-w-[29.2em] text-[17px] leading-[1.6] text-muted-foreground">
                                You don’t have to take our word for it. The code is public, and the
                                security page goes through every step, in plain words first.
                            </p>
                            <TextLink to="/security">How we protect your files</TextLink>
                        </LockStory>
                    </div>
                </section>

                <section
                    aria-labelledby="self-host-title"
                    className={cn(
                        container,
                        'grid items-start gap-8 py-14 lg:grid-cols-[5fr_7fr] lg:gap-16 lg:py-24',
                    )}
                >
                    <div className="flex flex-col gap-4">
                        <H2 id="self-host-title">Run it on your own server, for free.</H2>
                        <p className="max-w-[29.2em] text-[17px] leading-[1.6] text-muted-foreground">
                            The same HushOS that runs here can run on a machine you control, for
                            you, your family or your team. It takes four commands, and the guide
                            walks through each one.
                        </p>
                        <TextLink href="https://github.com/HushOS/HushOS/blob/main/docs/self-hosting.md">
                            Read the self-hosting guide
                        </TextLink>
                    </div>
                    <div className="min-w-0 overflow-hidden rounded-xl border border-rule bg-muted">
                        <div className="flex h-12 items-center justify-between border-b border-rule pr-2 pl-4">
                            <span className="text-sm font-semibold text-muted-foreground">
                                Terminal
                            </span>
                            <CopyCommands />
                        </div>
                        <pre className="overflow-x-auto px-4 py-4 font-mono text-xs leading-[2] sm:text-sm">
                            <code>
                                {commands.map((command, index) => (
                                    <span key={command}>
                                        <span className="text-muted-foreground select-none">
                                            ${' '}
                                        </span>
                                        {command}
                                        {index < commands.length - 1 ? '\n' : ''}
                                    </span>
                                ))}
                            </code>
                        </pre>
                    </div>
                </section>

                {latest && (
                    <section aria-labelledby="blog-title" className="border-t border-rule">
                        <div className={cn(container, 'flex flex-col gap-2 py-10 lg:py-14')}>
                            <h2 id="blog-title" className="text-[15px] text-muted-foreground">
                                From the blog · {formatDate(latest.meta.date)}
                            </h2>
                            <Link
                                to="/blog/$slug"
                                params={{ slug: latest.slug }}
                                className="group inline-flex w-fit items-baseline gap-3 text-2xl font-bold tracking-tight text-balance hover:text-primary"
                            >
                                {latest.meta.title}
                                <ArrowRightIcon
                                    className="size-5 shrink-0 self-center text-primary transition-transform group-hover:translate-x-0.5"
                                    aria-hidden="true"
                                />
                            </Link>
                        </div>
                    </section>
                )}
                <section aria-labelledby="faq-title" className="border-t border-rule">
                    <div
                        className={cn(
                            container,
                            'grid items-start gap-6 py-14 lg:grid-cols-[5fr_7fr] lg:gap-16 lg:py-24',
                        )}
                    >
                        <H2 id="faq-title">Questions people ask</H2>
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

                <section className="border-t border-rule">
                    <div
                        className={cn(
                            container,
                            'flex flex-col gap-6 py-14 lg:flex-row lg:items-center lg:justify-between lg:py-20',
                        )}
                    >
                        <div className="flex flex-col gap-3">
                            <H2>Try it with your own files.</H2>
                            <p className="text-[17px] text-muted-foreground">
                                {billingEnabled
                                    ? 'Free to start, no card needed. Pay only if you want more room.'
                                    : 'Make an account and drop your first files in.'}
                            </p>
                        </div>
                        <StartFree className="w-full lg:w-auto" />
                    </div>
                </section>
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
        <p className={cn(PRICE_LINE, 'text-foreground max-sm:text-center')}>
            {price.paid}{' '}
            <Link
                to="/pricing"
                className="font-semibold text-primary underline-offset-4 hover:text-primary-hover hover:underline"
            >
                See plans
            </Link>
        </p>
    );
}
