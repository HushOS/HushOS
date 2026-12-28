import { Link, useLocation, useRouteContext, type LinkProps } from '@tanstack/react-router';
import { cn } from 'cn';
import { CheckIcon, MenuIcon, XIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Brand, Wordmark } from '@/components/marks/brand';
import { container, StartFree } from '@/components/site/site';
import { StoreLinks } from '@/components/site/store-links';
import { AppearanceMenu, ThemeRow } from '@/components/theme/theme-toggle';
import { buttonVariants } from '@/components/ui/button';
import { Sheet, SheetClose, SheetContent, SheetTitle } from '@/components/ui/sheet';
import { comparisonNames } from '@/lib/site/compare-names';
import { useInApp } from '@/lib/site/in-app';
import { rememberReturn, signInReturn } from '@/lib/auth/return-to';

/*
 * The public site's header and footer. The header names the pages people choose between (the one
 * you are on in ink and bold), Sign in as text and Start free as the only filled button; on a
 * phone the pages move into a menu under it. Pricing and For teams show only where this server
 * sells plans, Family only where it sells family plans, and Phone apps only where it names a
 * store listing, as those pages themselves require.
 */

type Need = 'plans' | 'families' | 'stores';
type Page = { to: LinkProps['to']; label: string; needs?: Need };

const pages: Page[] = [
    { to: '/family-cloud-storage', label: 'Family', needs: 'families' },
    { to: '/pricing', label: 'Pricing', needs: 'plans' },
    { to: '/security', label: 'Security' },
    { to: '/apps', label: 'Phone apps', needs: 'stores' },
    { to: '/blog', label: 'Blog' },
];

/* In the footer and the phone menu's second row, not in the header. */
const teams: Page = { to: '/teams', label: 'For teams', needs: 'plans' };
const about: Page = { to: '/about', label: 'About' };

/* The pages this server has, of those given. */
function useShown() {
    const { billingEnabled, familiesSold, appStoreUrl, playStoreUrl } = useRouteContext({
        from: '__root__',
    });
    const has: Record<Need, boolean> = {
        plans: billingEnabled,
        families: familiesSold,
        stores: Boolean(appStoreUrl || playStoreUrl),
    };
    return (list: Page[]) => list.filter((page) => !page.needs || has[page.needs]);
}

const isAt = (pathname: string, to: string) => pathname === to || pathname.startsWith(`${to}/`);

/*
 * Sign in goes to the app, except from the few pages worth coming back to (signInReturn): a
 * shared link is remembered in this browser, key and all, and an invitation as plain `/join`
 * (its token is already in this tab's sessionStorage); pricing and an offer page come back
 * through `?redirect=`.
 */
function useSignIn() {
    const location = useLocation();
    const { redirect, remember } = signInReturn(location.pathname, location.searchStr);
    return {
        redirect,
        remember: () =>
            remember &&
            rememberReturn(
                window.location.pathname + window.location.search + window.location.hash,
            ),
    };
}

/* Sign in as quiet text, or nothing when signed in: Start free then reads Go to Drive. */
export function SessionLinks() {
    const { hasSession } = useRouteContext({ from: '__root__' });
    const signIn = useSignIn();
    return (
        <>
            {!hasSession && (
                <Link
                    to="/login"
                    search={{ redirect: signIn.redirect }}
                    onClick={signIn.remember}
                    className="flex h-9 items-center rounded-md px-3 text-[15px] font-semibold whitespace-nowrap hover:bg-hover"
                >
                    Sign in
                </Link>
            )}
            <StartFree short className="ml-1" />
        </>
    );
}

export function SiteHeader() {
    const shown = useShown()(pages);
    const { pathname } = useLocation();
    if (useInApp()) return <AppHeader />;
    return (
        <header className="sticky top-0 z-30 border-b border-rule bg-card/95 backdrop-blur supports-[backdrop-filter]:bg-card/85">
            <div className={cn(container, 'flex h-14 items-center gap-1 sm:h-16')}>
                <Brand className="mr-1 lg:mr-6" />
                <nav aria-label="Site" className="hidden items-center gap-0.5 md:flex">
                    {shown.map((page) => {
                        const here = isAt(pathname, page.to as string);
                        return (
                            <Link
                                key={page.label}
                                to={page.to}
                                aria-current={here ? 'page' : undefined}
                                className={cn(
                                    'flex h-9 items-center rounded-md px-2.5 text-[15px] whitespace-nowrap hover:bg-hover lg:px-3',
                                    here ? 'font-bold text-foreground' : 'text-muted-foreground',
                                )}
                            >
                                {page.label}
                            </Link>
                        );
                    })}
                </nav>
                <span className="flex-1" />
                <span className="flex items-center max-md:hidden">
                    <SessionLinks />
                </span>
                <span className="md:hidden">
                    <StartFree short />
                </span>
                <PhoneMenu shown={shown} pathname={pathname} />
            </div>
        </header>
    );
}

/* Opened from a phone app: the wordmark alone, leading nowhere. */
function AppHeader() {
    return (
        <header className="border-b border-rule bg-card">
            <div className={cn(container, 'flex h-14 items-center sm:h-16')}>
                <Wordmark />
            </div>
        </header>
    );
}

const menuButton =
    '-mr-2 ml-1 flex size-10 cursor-pointer items-center justify-center rounded-md outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring md:hidden';

/*
 * On a phone: every page in a menu under the header. The menu is a sheet from the top that draws
 * the header's own line again, with the close button where the menu button was, so nothing moves.
 */
function PhoneMenu({ shown, pathname }: { shown: Page[]; pathname: string }) {
    const [open, setOpen] = useState(false);
    const { hasSession } = useRouteContext({ from: '__root__' });
    const signIn = useSignIn();
    const more = useShown()([teams, about]);
    const close = () => setOpen(false);
    /* Widened past a phone (or turned on its side), the menu is hidden, but its backdrop would still cover the page. */
    useEffect(() => {
        if (!open) return;
        const wide = window.matchMedia('(min-width: 48rem)');
        const leave = () => wide.matches && setOpen(false);
        wide.addEventListener('change', leave);
        return () => wide.removeEventListener('change', leave);
    }, [open]);
    return (
        <>
            <button
                type="button"
                aria-label="Menu"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(true)}
                className={menuButton}
            >
                <MenuIcon className="size-[22px]" strokeWidth={2} aria-hidden="true" />
            </button>
            <Sheet open={open} onOpenChange={setOpen}>
                <SheetContent
                    side="top"
                    showCloseButton={false}
                    // A short phone (an SE, a landscape phone) cannot show the whole menu; it scrolls.
                    // It fades in place: the header's line is drawn twice, and must not move.
                    className="max-h-dvh gap-0 overflow-y-auto overscroll-contain border-rule bg-card md:hidden data-[side=top]:data-ending-style:translate-y-0 data-[side=top]:data-starting-style:translate-y-0"
                >
                    <SheetTitle className="sr-only">Menu</SheetTitle>
                    <div
                        className={cn(
                            container,
                            'flex h-14 shrink-0 items-center gap-1 border-b border-rule sm:h-16',
                        )}
                    >
                        <Brand className="mr-1" onClick={close} />
                        <span className="flex-1" />
                        <StartFree short />
                        <SheetClose aria-label="Close" className={menuButton}>
                            <XIcon className="size-[22px]" strokeWidth={2} aria-hidden="true" />
                        </SheetClose>
                    </div>
                    <div className={cn(container, 'pt-1 pb-5')}>
                        <nav aria-label="Site" className="flex flex-col">
                            {shown.map((page) => {
                                const here = isAt(pathname, page.to as string);
                                return (
                                    <Link
                                        key={page.label}
                                        to={page.to}
                                        onClick={close}
                                        aria-current={here ? 'page' : undefined}
                                        className="flex h-[50px] items-center justify-between text-lg font-semibold"
                                    >
                                        {page.label}
                                        {here && (
                                            <CheckIcon
                                                className="size-5 text-primary"
                                                strokeWidth={2.6}
                                                aria-hidden="true"
                                            />
                                        )}
                                    </Link>
                                );
                            })}
                            <div className="mt-3.5 flex flex-wrap items-center gap-x-5 text-base text-muted-foreground">
                                {more.map((page) => (
                                    <Link
                                        key={page.label}
                                        to={page.to}
                                        onClick={close}
                                        aria-current={
                                            isAt(pathname, page.to as string) ? 'page' : undefined
                                        }
                                        className="flex h-11 items-center hover:text-foreground aria-[current]:font-bold aria-[current]:text-foreground"
                                    >
                                        {page.label}
                                    </Link>
                                ))}
                            </div>
                        </nav>
                        <ThemeRow className="mt-1" />
                        {/* Start free, or Go to Drive, is in the header's line above. */}
                        {!hasSession && (
                            <Link
                                to="/login"
                                search={{ redirect: signIn.redirect }}
                                onClick={signIn.remember}
                                className={buttonVariants({
                                    size: 'lg',
                                    variant: 'outline',
                                    className: 'mt-4',
                                })}
                            >
                                Sign in
                            </Link>
                        )}
                    </div>
                </SheetContent>
            </Sheet>
        </>
    );
}

type FooterItem =
    | { label: string; to: LinkProps['to'] }
    | { label: string; vs: string }
    | { label: string; href: string };

const footerLink =
    'inline-flex min-h-8 items-center whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground hover:underline pointer-coarse:min-h-10';

function FooterLink({ item }: { item: FooterItem }) {
    if ('vs' in item)
        return (
            <Link to="/vs/$slug" params={{ slug: item.vs }} className={footerLink}>
                {item.label}
            </Link>
        );
    if ('href' in item)
        return (
            <a href={item.href} target="_blank" rel="noreferrer" className={footerLink}>
                {item.label}
            </a>
        );
    return (
        <Link to={item.to} className={footerLink}>
            {item.label}
        </Link>
    );
}

/*
 * The footer of a page somebody was sent, which isn't ours to fill: help, the rules, and the theme,
 * in line with the page's header.
 */
export function ShortFooter() {
    return (
        <footer className="border-t border-rule px-4 text-sm sm:px-8">
            <div className="flex flex-wrap items-center gap-x-5 py-2.5">
                {(['Support', 'Terms', 'Privacy'] as const).map((label) => (
                    <FooterLink
                        key={label}
                        item={{ label, to: `/${label.toLowerCase() as Lowercase<typeof label>}` }}
                    />
                ))}
                <span className="grow" />
                <AppearanceMenu className="min-h-8 pointer-coarse:min-h-10" />
            </div>
        </footer>
    );
}

/*
 * One line on what HushOS is, then four columns: the site, how to check what it says, who makes
 * it, and help; then every comparison on one line. The last line says where the hosted service
 * runs, only on the hosted service, and holds the appearance control.
 */
export function SiteFooter() {
    if (useInApp()) return null;
    return <FullFooter />;
}

function FullFooter() {
    // Read once per mount: render stays pure, and the year cannot change between renders.
    const [year] = useState(() => new Date().getFullYear());
    const { operatorName, billingEnabled, familiesSold } = useRouteContext({ from: '__root__' });
    const shown = useShown();
    const columns: { title: string; items: FooterItem[] }[] = [
        {
            title: 'HushOS',
            items: [
                { label: 'Drive', to: '/' },
                ...shown([
                    ...pages.filter(({ to }) => to !== '/security' && to !== '/blog'),
                    teams,
                ]),
            ],
        },
        {
            title: 'Check us',
            items: [
                { label: 'Security', to: '/security' },
                { label: 'The exact terms', to: '/security/exact' },
                { label: 'Code on GitHub', href: 'https://github.com/HushOS/HushOS' },
                {
                    label: 'Run it yourself',
                    href: 'https://github.com/HushOS/HushOS/blob/main/docs/self-hosting.md',
                },
                {
                    label: 'Licence (AGPL-3.0)',
                    href: 'https://github.com/HushOS/HushOS/blob/main/LICENSE',
                },
            ],
        },
        {
            title: 'Company',
            items: [
                about,
                { label: 'Blog', to: '/blog' },
                { label: 'Roadmap', to: '/roadmap' },
                { label: 'Follow on X', href: 'https://x.com/TheHushOS' },
            ],
        },
        {
            title: 'Help',
            items: [
                { label: 'Support', to: '/support' },
                { label: 'Terms', to: '/terms' },
                { label: 'Privacy', to: '/privacy' },
            ],
        },
    ];
    return (
        <footer className="border-t border-rule bg-muted/50 text-[15px]">
            <div className={cn(container, 'pt-10 pb-8 sm:pt-13')}>
                <div className="grid grid-cols-2 gap-x-7 gap-y-9 lg:grid-cols-[1.5fr_repeat(4,1fr)]">
                    <div className="col-span-2 flex flex-col gap-3 lg:col-span-1">
                        <Brand className="w-fit" />
                        <p className="max-w-[19.9em] text-muted-foreground">
                            Private storage that works like the drive you already use.
                        </p>
                        {/* The stores' badges, each only where this server names its listing. */}
                        <StoreLinks className="mt-2" />
                    </div>
                    {columns.map((column) => (
                        <nav key={column.title} aria-label={column.title}>
                            <span className="mb-2 block font-bold">{column.title}</span>
                            <ul>
                                {column.items.map((item) => (
                                    <li key={item.label} className="flex">
                                        <FooterLink item={item} />
                                    </li>
                                ))}
                            </ul>
                        </nav>
                    ))}
                </div>
                <nav aria-label="HushOS compared with" className="mt-9">
                    <ul className="flex flex-wrap items-center gap-x-4.5">
                        <li className="font-bold" aria-hidden="true">
                            HushOS compared with
                        </li>
                        {comparisonNames.map((entry) => (
                            <li key={entry.slug} className="flex">
                                <FooterLink item={{ label: entry.name, vs: entry.slug }} />
                            </li>
                        ))}
                        {/* Only where this server sells family plans: the page is a 404 elsewhere. */}
                        {familiesSold && (
                            <li className="flex">
                                <FooterLink
                                    item={{ label: 'Family plans', to: '/family-cloud-storage' }}
                                />
                            </li>
                        )}
                    </ul>
                </nav>
                <div className="mt-8 flex flex-wrap items-center gap-x-6 gap-y-1.5 text-sm text-muted-foreground">
                    <span className="grow">
                        © {year} {(operatorName ?? 'HushOS').replace(/\.$/, '')}. Free software,
                        yours to run.
                    </span>
                    {billingEnabled && <span>Servers and storage in the EU.</span>}
                    <AppearanceMenu className="min-h-8 pointer-coarse:min-h-10" />
                </div>
            </div>
        </footer>
    );
}
