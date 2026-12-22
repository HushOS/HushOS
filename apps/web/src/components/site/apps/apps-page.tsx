import { Link, useRouteContext } from '@tanstack/react-router';
import { cn } from 'cn';
import { ArrowRightIcon } from 'lucide-react';
import { QrCode } from '@/components/marks/qr-code';
import { Play } from '@/components/site/apps/play';
import { PhoneShot } from '@/components/site/screenshot';
import {
    container,
    Faq,
    H1,
    H2,
    section,
    sectionColumns,
    sectionHeading,
    SitePage,
    TextLink,
} from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { StoreLinks } from '@/components/site/store-links';

/*
 * The Phone apps page: what a press does, shown on both phones, then where to get the apps,
 * everything they do, and what stays private on the phone. Only the phones whose listing this
 * server names are shown.
 */

const does = [
    {
        title: 'Your folders and files',
        text: 'Browse, search, upload, move, rename, copy and trash, with the same colours and tags as on the web.',
    },
    {
        title: 'Sharing and links',
        text: 'Share a folder with someone you’ve added, or make a link, with a password if you like.',
    },
    {
        title: 'Your family',
        text: 'The family folders sit beside your own. Invite people, let them in and change what they can do from the phone.',
    },
    {
        title: 'Files kept on the phone',
        text: 'Keep a file or a whole folder, and it opens without a connection.',
    },
    {
        title: 'The phone’s own Files app',
        text: 'HushOS shows up there as a place, so other apps can open from it and save into it.',
    },
    {
        title: 'Save to HushOS',
        text: 'Send a photo or a file from another app straight into a folder.',
    },
    { title: 'Take photo and Scan document', text: 'Both are under the + button.' },
    {
        title: 'Notifications',
        text: 'A new sign-in, something shared with you, an invitation to a family.',
    },
    {
        title: 'Editing',
        text: 'Text, tables, photos and PDF pages, changed on the phone and saved as a new locked version.',
    },
    { title: 'Your own server', text: 'The gear on the sign-in screen takes its address.' },
];

const kept = [
    'No analytics, no advertising and no tracking in either app.',
    'Files are locked on the phone before they upload, and unlocked on it when you open them.',
    'Signing out removes everything of yours from the phone.',
    'Your files and lists stay out of the phone’s backups.',
    'The apps have no lock of their own. Your phone’s passcode is the lock.',
];

const questions = [
    {
        q: 'Is it the same account as on the web?',
        a: 'Yes. The same account, the same keys and the same files. A folder you make on the phone is there in the browser.',
    },
    {
        q: 'Do I need to be online?',
        a: 'For files you keep on the phone, no. You can also browse and search your folders without a connection. Anything else opens when you’re back.',
    },
    {
        q: 'What about my computer?',
        a: 'On a computer, HushOS runs in the browser. There is no desktop app yet, so there’s no folder on it that stays in sync by itself.',
    },
    {
        q: 'Can I read the code?',
        a: (
            <>
                Yes. Both apps are open source, like the rest of HushOS, and each{' '}
                <a
                    href="https://github.com/HushOS/HushOS/releases"
                    target="_blank"
                    rel="noreferrer"
                    className="text-link"
                >
                    release
                </a>{' '}
                is on GitHub too.
            </>
        ),
    },
];

export function PhoneAppsPage({ origin }: { origin: string }) {
    const { appStoreUrl, playStoreUrl, familiesSold } = useRouteContext({ from: '__root__' });
    const platforms = [
        ...(appStoreUrl ? (['ios'] as const) : []),
        ...(playStoreUrl ? (['android'] as const) : []),
    ];
    const both = platforms.length === 2;
    const needs = [
        ...(appStoreUrl ? ['iOS 26 or later'] : []),
        ...(playStoreUrl ? ['Android 10 or later'] : []),
    ].join(' and ');
    return (
        <SitePage identity="apps">
            <SiteHeader />
            <main className="flex-1 text-[17px] leading-[1.6]">
                <div className="id-band pt-9 sm:pt-16">
                    <div className={container}>
                        <Play platforms={platforms}>
                            <H1 className="text-[43px] leading-[1.02] lg:text-[72px] lg:leading-[1.02]">
                                Your drive, in your pocket.
                            </H1>
                            <p className="mt-4.5 max-w-[34em] text-lg leading-normal text-pretty sm:text-[21px]">
                                HushOS for{' '}
                                {both ? 'iPhone and Android' : appStoreUrl ? 'iPhone' : 'Android'}.
                                The same files, folders and family as on the web, plus the things
                                only a phone can do. Press one.
                            </p>
                        </Play>
                    </div>
                </div>

                <section aria-labelledby="get-title" className="bg-muted py-12 sm:py-14">
                    <div className={cn(container, 'flex items-center justify-between gap-x-16')}>
                        <div>
                            <H2
                                id="get-title"
                                className="text-[27px] leading-[1.06] sm:text-[34px] sm:leading-[1.06]"
                            >
                                Get it
                            </H2>
                            <p className="mt-3.5 text-pretty text-muted-foreground">
                                Free, on {needs}. Make your account in the app, or sign in to the
                                one you have.
                            </p>
                            <StoreLinks className="mt-4" />
                        </div>
                        {/* For someone reading on a computer: on a phone the badges are the way. */}
                        <div className="shrink-0 rounded-[14px] bg-white p-3.5 max-md:hidden">
                            <QrCode
                                value={`${origin}/apps`}
                                size={136}
                                title="A code that opens this page on your phone"
                            />
                        </div>
                    </div>
                </section>

                <section aria-labelledby="does-title" className={section}>
                    <div className={container}>
                        <H2 id="does-title" className={sectionHeading}>
                            Everything it does
                        </H2>
                        <ul className="mt-8 gap-x-16 md:columns-2">
                            {does.map(({ title, text }) => (
                                <li key={title} className="break-inside-avoid pb-5 text-pretty">
                                    <b className="block font-bold">{title}</b>
                                    <span className="text-muted-foreground">{text}</span>
                                </li>
                            ))}
                        </ul>
                        <Link
                            to="/blog/$slug"
                            params={{ slug: 'phone-apps' }}
                            className="mt-4 inline-flex min-h-8 items-center gap-1.5 font-semibold text-primary underline-offset-4 hover:underline pointer-coarse:min-h-11"
                        >
                            More about the apps, in the blog
                            <ArrowRightIcon
                                className="size-4"
                                strokeWidth={2.3}
                                aria-hidden="true"
                            />
                        </Link>
                    </div>
                </section>

                {both && (
                    <section aria-labelledby="both-title">
                        <div
                            className={cn(
                                container,
                                'grid items-end gap-x-14 gap-y-9 md:grid-cols-[5fr_6fr]',
                            )}
                        >
                            <div className="md:self-center md:pb-24">
                                <H2 id="both-title" className={sectionHeading}>
                                    Yours is an iPhone. Theirs isn’t.
                                </H2>
                                <p className="mt-4.5 text-pretty text-muted-foreground">
                                    It makes no difference. Put the Lisbon photos in one folder, and
                                    they open on both, sharp and full size.
                                </p>
                                <p className="mt-3.5 text-pretty text-muted-foreground">
                                    Share the folder with them once. They sign in on their phone,
                                    and it’s there.
                                </p>
                                {familiesSold && (
                                    <TextLink
                                        to="/family-cloud-storage"
                                        className="mt-5 min-h-8 text-[17px] pointer-coarse:min-h-11"
                                    >
                                        HushOS for a family
                                    </TextLink>
                                )}
                            </div>
                            <div className="flex h-78 justify-center gap-4 overflow-hidden pt-2 max-[360px]:h-68 sm:gap-7 lg:h-[460px]">
                                {platforms.map((platform) => (
                                    <PhoneShot
                                        key={platform}
                                        platform={platform}
                                        screen="folder"
                                        crop
                                        sizes="(min-width: 64rem) 16rem, 45vw"
                                        alt="The Lisbon 2026 folder, with its photos"
                                        className="w-[47%] max-w-62.5 self-start"
                                    />
                                ))}
                            </div>
                        </div>
                    </section>
                )}

                <section aria-labelledby="private-title" className={cn(section, 'bg-muted')}>
                    <div className={cn(container, sectionColumns)}>
                        <H2 id="private-title" className={sectionHeading}>
                            Private on the phone, too.
                        </H2>
                        <ul className="grid gap-5.5">
                            {kept.map((line) => (
                                <li key={line} className="text-pretty">
                                    {line}
                                </li>
                            ))}
                        </ul>
                    </div>
                </section>

                <section aria-labelledby="faq-title" className={section}>
                    <div className={cn(container, sectionColumns)}>
                        <H2 id="faq-title" className={sectionHeading}>
                            Questions
                        </H2>
                        <Faq items={questions} />
                    </div>
                </section>
            </main>
            <SiteFooter />
        </SitePage>
    );
}
