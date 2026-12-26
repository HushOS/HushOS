import { useRouteContext } from '@tanstack/react-router';
import { cn } from 'cn';
import { ArrowRightIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { LockedName } from '@/components/site/locked-name';
import { PageLink } from '@/components/site/page-link';
import { LinkAnatomy, PaddingDemo } from '@/components/site/security-demos';
import {
    container,
    H1,
    H2,
    LastCall,
    section,
    sectionColumns,
    sectionHeading,
    SitePage,
    TextLink,
} from '@/components/site/site';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { formatQuota } from '@/lib/billing/queries';
import { useInApp } from '@/lib/site/in-app';

/*
 * /security: what we can see and what we can't, in plain words. Every claim here is a shorter
 * form of one on /security/exact, which has the same ids, so a link to /security#recovery and one
 * to /security/exact#recovery land on the same subject. When a sentence here changes, so does
 * SECURITY_UPDATED (lib/site/security.ts), which search engines read.
 */

const answers: { id: string; title: string; text: string; demo?: ReactNode }[] = [
    {
        id: 'password',
        title: 'Your password stays with you.',
        text: 'Signing in proves you know it without sending it, not even scrambled. You can add a second step: a passkey, an app’s code or a yes from another device.',
    },
    {
        id: 'keys',
        title: 'Your keys are made on your device.',
        text: 'Your phone or computer makes them when you sign up. The copies we hold are locked, by your password and by your 24 words.',
    },
    {
        id: 'recovery',
        title: 'Your 24 words get you back in.',
        text: 'With them and a link we email you, you set a new password and your files stay as they were. Email alone never gets anyone in.',
    },
    {
        id: 'files',
        title: 'Files are locked before they’re sent.',
        text: 'The name, the contents and the thumbnail. We learn roughly how big a file is, and even that is rounded up. Try one:',
        demo: <PaddingDemo />,
    },
    {
        id: 'sharing',
        title: 'Sharing gives one person their own key.',
        text: 'Your device makes it for their devices alone, in a way designed to resist future quantum computers too. To be sure it’s really them, compare twelve words, in person or on a call.',
    },
    {
        id: 'links',
        title: 'Links keep their secret from us.',
        text: 'Browsers never send the part after the #. That part is the key. A link that lets people add files shows them nothing of what’s in the folder.',
        demo: <LinkAnatomy />,
    },
    {
        id: 'stop',
        title: 'Stopping a share changes the locks.',
        text: 'They’re refused on their next request, and then the folder gets new keys. What they already downloaded, they keep.',
    },
    {
        id: 'reports',
        title: 'Anything shared can be reported.',
        text: 'It’s the one way we see a file: someone who can already open it reports it, and their device locks that item’s key to us. Nobody else can report what you haven’t shared.',
    },
    {
        id: 'where',
        title: 'It runs in the EU, or on your own server.',
        text: 'hushos.com is run by HushOS, Inc., a company in Delaware in the United States, with servers and storage in the European Union. Anyone can run their own copy.',
    },
];

/*
 * What the server holds or learns, checked against the database's tables. `paid` is said only where
 * plans are sold, `counted` only where this server counts visits: two settings, either without the other.
 */
const seen: { what: string; text: string; paid?: string | true; counted?: string }[] = [
    {
        what: 'You',
        text: 'Your name, your email address, and which account or creator’s code you signed up through.',
    },
    {
        what: 'Your sign-ins',
        text: 'When each session began and when it ends. Each device’s name and kind, how it signed in, when you added it, and when it was last active, to the hour.',
    },
    {
        what: 'Two-step sign-in',
        text: 'Whether it’s on, your methods and the names you gave them, and 90 days of when each was used. Your authenticator app’s secret, because checking a code needs it. While you’re being asked to approve a sign-in, roughly where that device is.',
    },
    {
        what: 'Your files',
        text: 'How many files and folders you have, how they nest and which are in Trash. About how big each one is, when it was saved and by which account, and which ones a device fetches. That you keep a list of tags, and about how long it is.',
    },
    {
        what: 'Sharing',
        text: 'Which items you share, with which accounts, and what each may do. That a link exists, whether people can view or add files with it, whether it has a password, when it ends, how often it was opened, and which files came through it.',
    },
    {
        what: 'Your family',
        text: 'Its name, who is in it, who manages it, who invited whom and at which address, and how many family folders there are and how big.',
    },
    {
        what: 'Notifications',
        text: 'Which of your devices get them. What each one was about, for 30 days, even if no device gets it.',
    },
    {
        what: 'Paying',
        text: 'Your plan, its dates and your customer number at Polar. Your card stays with Polar.',
        paid: true,
    },
    {
        what: 'Your connection',
        text: 'Your IP address reaches us, as it does any site you open. We use it to slow down guessing and abuse, keep only a scrambled form of it for that, and don’t write it in our logs.',
        paid: ' When you pay, Polar gets it to work out tax.',
        counted: ' On public pages like this one we count visits, without names or cookies.',
    },
    {
        what: 'What someone reports',
        text: 'That one file, or that folder and everything in it, names included. The person who reports it opens it to us.',
    },
];

const unseen = [
    'Your password or your 24 words',
    'The name of any file or folder',
    'What’s in them, thumbnails included',
    'What you search for',
    'Your tags, or what carries them',
    'What a link opens, its title or its password',
    'The keys to any of it',
];

const limits = [
    {
        what: 'Bring back lost words.',
        text: 'Lose your password, your 24 words and every device that remembers you, and the files are gone for good.',
    },
    {
        what: 'Reach into someone else’s device.',
        text: 'What a person downloaded while they had access stays with them.',
    },
    {
        what: 'Guard an unlocked phone.',
        text: 'The apps have no lock of their own. Whoever can use your unlocked phone can open your drive.',
    },
    {
        what: 'Vouch for someone you never checked.',
        text: 'The first time you share with a person, you trust the keys we hand you. Twelve words, compared once, settle it.',
    },
];

/* Every answer's way to its full account. The subject is said to a screen reader, which may hear the link alone. */
function ExactLink({ id, about }: { id: string; about: string }) {
    return (
        <PageLink
            to={`/security/exact#${id}`}
            className="mt-2.5 inline-flex min-h-8 items-center gap-1.5 text-[17px] font-semibold text-primary underline-offset-4 hover:underline pointer-coarse:min-h-11"
        >
            The exact terms<span className="sr-only">: {about}</span>
            <ArrowRightIcon className="size-4" strokeWidth={2.3} aria-hidden="true" />
        </PageLink>
    );
}

export function SecurityPage({ countsVisits }: { countsVisits: boolean }) {
    const { hasSession, billingEnabled, freeQuotaBytes } = useRouteContext({ from: '__root__' });
    const inApp = useInApp();
    return (
        <SitePage identity="security">
            <SiteHeader />
            <main className="flex-1 text-[17px] leading-[1.6]">
                <div className={cn(container, 'pt-12 sm:pt-16')}>
                    <H1 className="text-[43px] leading-[1.02] lg:text-[72px] lg:leading-[1.02]">
                        What we can see, and what we can’t.
                    </H1>
                    <p className="mt-5 max-w-[34em] text-lg leading-normal text-pretty text-muted-foreground sm:text-[21px]">
                        Name a file, any file. It’s locked in this browser as you type, the way
                        HushOS locks one before it leaves you. The dots are what we’d get.
                    </p>
                    <LockedName />
                </div>

                <section className="pt-15 pb-10 sm:pt-20">
                    <div className={container}>
                        <H2 className={cn(sectionHeading, 'mb-9')}>
                            How it works, in nine short answers
                        </H2>
                        {answers.map(({ id, title, text, demo }) => (
                            <div
                                key={id}
                                id={id}
                                className="grid scroll-mt-16 gap-x-16 gap-y-2.5 border-t border-rule py-8.5 md:grid-cols-[4fr_8fr]"
                            >
                                <h3 className="text-[23px] leading-[1.15] font-extrabold tracking-[-0.025em] text-balance sm:text-[26px]">
                                    {title}
                                </h3>
                                <div className="min-w-0">
                                    <p className="max-w-[41em] text-pretty">{text}</p>
                                    {demo}
                                    <ExactLink id={id} about={title} />
                                </div>
                            </div>
                        ))}
                    </div>
                </section>

                <section id="sees" className={cn(section, 'scroll-mt-14 bg-muted')}>
                    <div className={container}>
                        <H2 className={sectionHeading}>The whole list, in short</H2>
                        <div className="mt-8 grid gap-x-18 gap-y-10 md:grid-cols-[7fr_4fr]">
                            <div>
                                <h3 className="mb-4.5 text-[21px] font-bold">We can see</h3>
                                <dl className="grid gap-4.5">
                                    {seen.map(
                                        ({ what, text, paid, counted }) =>
                                            (paid !== true || billingEnabled) && (
                                                <div
                                                    key={what}
                                                    className="grid gap-x-6 gap-y-0.5 md:grid-cols-[150px_minmax(0,1fr)]"
                                                >
                                                    <dt className="font-bold">{what}</dt>
                                                    <dd className="text-pretty text-muted-foreground">
                                                        {text}
                                                        {typeof paid === 'string' &&
                                                            billingEnabled &&
                                                            paid}
                                                        {countsVisits && counted}
                                                    </dd>
                                                </div>
                                            ),
                                    )}
                                </dl>
                            </div>
                            {/* First on a phone, where the two lists are one column. */}
                            <div className="max-md:row-start-1 md:sticky md:top-24 md:self-start">
                                <h3 className="mb-4.5 text-[21px] font-bold">We can’t see</h3>
                                <ul className="grid gap-3.5">
                                    {unseen.map((item) => (
                                        <li key={item} className="text-pretty">
                                            {item}
                                        </li>
                                    ))}
                                </ul>
                                <p className="mt-5 text-pretty text-muted-foreground">
                                    One exception: when someone who can open an item reports it, we
                                    get its key. Then we see its name and what’s in it.
                                </p>
                            </div>
                        </div>
                        <div className="mt-3">
                            <ExactLink id="sees" about="what the server can see" />
                        </div>
                    </div>
                </section>

                <section id="limits" className={cn(section, 'scroll-mt-14')}>
                    <div className={cn(container, sectionColumns)}>
                        <div>
                            <H2 className={sectionHeading}>What this can’t do</H2>
                            <p className="mt-4 text-muted-foreground">
                                Better from us than from a forum.
                            </p>
                            <ExactLink id="limits" about="what this can’t do" />
                        </div>
                        <ul className="grid gap-5.5">
                            {limits.map(({ what, text }) => (
                                <li key={what} className="text-pretty">
                                    <strong className="font-bold">{what}</strong>{' '}
                                    <span className="text-muted-foreground">{text}</span>
                                </li>
                            ))}
                        </ul>
                    </div>
                </section>

                <section id="code" className={cn(section, 'scroll-mt-14 bg-muted')}>
                    <div className={cn(container, sectionColumns)}>
                        <H2 className={sectionHeading}>Has anyone checked?</H2>
                        <div>
                            <p className="text-lg leading-normal text-pretty sm:text-[21px]">
                                Anyone can, and you don’t need our permission. The apps and the
                                server are open source.
                            </p>
                            <p className="mt-4 text-pretty text-muted-foreground">
                                No independent audit has been published yet. If you find something
                                wrong, there’s a private way to tell us, and we credit people who
                                do.
                            </p>
                            <div className="mt-2 flex flex-wrap items-center gap-x-5 [&_a]:mt-2.5 [&_a]:min-h-8 pointer-coarse:[&_a]:min-h-11">
                                <TextLink
                                    href="https://github.com/HushOS/HushOS"
                                    className="text-[17px]"
                                >
                                    Read the code on GitHub
                                </TextLink>
                                <TextLink
                                    href="https://github.com/HushOS/HushOS/blob/main/SECURITY.md"
                                    className="text-[17px]"
                                >
                                    Report a problem privately
                                </TextLink>
                                <ExactLink id="code" about="check it yourself" />
                            </div>
                        </div>
                    </div>
                </section>

                {/* Nothing that leads to a plan when a phone app opened the page. */}
                {!inApp && (
                    <LastCall title="Now try it with a real one.">
                        {billingEnabled &&
                            !hasSession &&
                            `${formatQuota(freeQuotaBytes)} is free, no card needed.`}
                    </LastCall>
                )}
            </main>
            <SiteFooter />
        </SitePage>
    );
}
