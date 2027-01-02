import sansLatin from '@fontsource-variable/geist/files/geist-latin-wght-normal.woff2?url';
import geistMonoLatin from '@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2?url';
import type { RequestLogger } from '@hushos/logging';
import { safeErrorHandler } from '@hushos/logging/nitro';
import type { QueryClient } from '@tanstack/react-query';
import {
    createRootRouteWithContext,
    HeadContent,
    Link,
    Outlet,
    redirect,
    ScriptOnce,
    Scripts,
    useLocation,
} from '@tanstack/react-router';
import { createMiddleware } from '@tanstack/react-start';
import { use, useEffect, useRef, type ReactNode } from 'react';

import { NewPhraseGate } from '@/components/account/new-phrase-gate';
import { MotionProvider } from '@/components/shared/motion';
import {
    analyticsAllowed,
    analyticsScript,
    getAnalyticsServerFn,
    installAnalyticsFilter,
    leaveAnalytics,
} from '@/lib/site/analytics';
import {
    checkRelease,
    getReleaseServerFn,
    mayReloadPublicPage,
    reloadIfStale,
    setServedRelease,
    startReleaseChecks,
    useReleaseStale,
} from '@/lib/platform/release';
import {
    DIDNT_LOAD,
    firstPageDrawn,
    isMissingFile,
    loadAgainScript,
    loadingAgain,
} from '@/lib/platform/load-again';
import { SiteFooter, SiteHeader } from '@/components/site/site-header';
import { ThemeProvider, useTheme } from '@/components/theme/theme-provider';
import { Button } from '@/components/ui/button';
import { Toaster } from '@/components/ui/toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { trackMoved } from '@/lib/platform/moved';
import { watchOwnReloads } from '@/lib/platform/own-reload';
import { sessionHint } from '@/lib/auth/session';
import { keepSiteFacts, siteFacts } from '@/lib/site/site-facts';
import { initSounds } from '@/lib/platform/sounds';
import { getContrastServerFn, getThemeServerFn } from '@/lib/platform/theme';
import { isAppleTouch, viewportContent } from '@/lib/platform/viewport';
import { forgetReturn } from '@/lib/auth/return-to';
import styles from '@/styles.css?url';
import { ThemeColor } from '@/components/theme/theme-color';
import { SitePage } from '@/components/site/site';

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
    server: {
        middleware: [
            createMiddleware().server(
                safeErrorHandler(
                    async () =>
                        (await import('nitro/context')).useRequest().context?.log as
                            | RequestLogger
                            | undefined,
                ),
            ),
        ],
    },
    // Public pages learn from the server whether the cookie still opens a session (sessionHint);
    // the protected layout validates for real when the user goes in.
    beforeLoad: async ({ context, location }) => {
        // Into a private page from one that loaded analytics: a full load leaves the script behind.
        if (leaveAnalytics(location.pathname))
            throw redirect({ href: location.href, reloadDocument: true });
        const [hasSession, facts] = await Promise.all([
            sessionHint(context.queryClient, location.pathname),
            siteFacts(),
        ]);
        return { ...facts, hasSession };
    },
    // Then the loader, so `head` knows its shape: the theme, and whether analytics may load here.
    loader: async ({ location }) => ({
        theme: await getThemeServerFn(),
        contrast: await getContrastServerFn(),
        analytics: analyticsAllowed(location.pathname) ? await getAnalyticsServerFn() : null,
        release: await getReleaseServerFn(),
        apple: isAppleTouch(),
    }),
    head: ({ loaderData }) => ({
        meta: [
            { charSet: 'utf-8' },
            {
                name: 'viewport',
                content: viewportContent(loaderData?.apple ?? false),
            },
            { title: 'HushOS' },
            {
                name: 'description',
                content: 'An open-source, self-hostable productivity suite.',
            },
            { name: 'application-name', content: 'HushOS' },
            // Installable as an app on every platform; there is no offline mode yet.
            { name: 'mobile-web-app-capable', content: 'yes' },
            { name: 'apple-mobile-web-app-capable', content: 'yes' },
            { name: 'apple-mobile-web-app-title', content: 'HushOS' },
            { name: 'apple-mobile-web-app-status-bar-style', content: 'default' },
            // theme-color is in Document's head: the router keeps one meta per name, and
            // following the computer takes two, one per scheme.
            { name: 'msapplication-TileColor', content: '#000000' },
            { name: 'msapplication-config', content: '/browserconfig.xml' },
        ],
        links: [
            {
                rel: 'preload',
                href: sansLatin,
                as: 'font',
                type: 'font/woff2',
                crossOrigin: 'anonymous',
            },
            {
                rel: 'preload',
                href: geistMonoLatin,
                as: 'font',
                type: 'font/woff2',
                crossOrigin: 'anonymous',
            },
            { rel: 'stylesheet', href: styles },
            { rel: 'icon', href: '/favicon.ico', sizes: 'any' },
            { rel: 'icon', href: '/favicon-32x32.png', type: 'image/png', sizes: '32x32' },
            { rel: 'icon', href: '/favicon-16x16.png', type: 'image/png', sizes: '16x16' },
            { rel: 'apple-touch-icon', href: '/apple-touch-icon.png', sizes: '180x180' },
            { rel: 'mask-icon', href: '/safari-pinned-tab.svg', color: '#000000' },
            { rel: 'manifest', href: '/manifest.json' },
        ],
        // Umami on the public pages only; a private page's loader hands back no script.
        scripts: loaderData?.analytics ? [analyticsScript(loaderData.analytics)] : [],
    }),
    headers: () => ({ 'Cache-Control': 'private, no-store', Vary: 'Cookie' }),
    shellComponent: RootDocument,
    component: Outlet,
    notFoundComponent: () => (
        <StatusPage title="This page doesn’t exist." description="The page may have moved." />
    ),
    errorComponent: ({ error, reset }) =>
        isMissingFile(error) ? (
            <StatusPage
                title={DIDNT_LOAD.title}
                description={DIDNT_LOAD.description}
                action={
                    <Button onClick={() => window.location.reload()} variant="outline">
                        {DIDNT_LOAD.action}
                    </Button>
                }
            />
        ) : (
            <StatusPage
                title="Something went wrong."
                description="Try again, or reload the page."
                action={
                    <Button onClick={reset} variant="outline">
                        Try again
                    </Button>
                }
            />
        ),
});

function StatusPage({
    title,
    description,
    action,
}: {
    title: string;
    description: string;
    action?: ReactNode;
}) {
    // A public page, so its edges match it (identities.css, Browser edges); the panel is
    // raised off the page's own card.
    return (
        <SitePage>
            <SiteHeader />
            <main className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center px-4 py-16">
                <div className="rounded-2xl border border-rule bg-popover px-6 py-8 shadow-sm sm:px-8">
                    <h1 className="text-2xl font-bold tracking-tight text-balance">{title}</h1>
                    <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                        {description}
                    </p>
                    <div className="mt-6 flex flex-wrap items-center gap-4">
                        {action}
                        <Link to="/" className="text-link text-sm">
                            Return home
                        </Link>
                    </div>
                </div>
            </main>
            <SiteFooter />
        </SitePage>
    );
}

const never = new Promise<never>(() => {});

function RootDocument({ children }: { children: ReactNode }) {
    // The server's page stays as it is until the reload, and none of this is ever drawn.
    if (loadingAgain()) use(never);
    const data = Route.useLoaderData();
    const context = Route.useRouteContext();
    // The document brought them; without this the browser's first move would ask for them again.
    useEffect(() => keepSiteFacts(context), [context]);
    useEffect(firstPageDrawn, []);
    return (
        <ThemeProvider theme={data?.theme ?? 'system'} contrast={data?.contrast ?? false}>
            <Document release={data?.release ?? null}>{children}</Document>
        </ThemeProvider>
    );
}

/*
 * Every form is the page's script's to send. The policy's form-action stops the browser's own
 * submission as well, but Chromium then stops reading the page where it is: an Enter pressed while
 * the end of the page was still on its way lost the main script with it, and the page never came
 * to life. So the submission doesn't start at all. First in the head, before any form is drawn.
 */
const keepSubmits = `document.addEventListener("submit",function(e){e.preventDefault()},true)`;

function Document({ children, release }: { children: ReactNode; release: string | null }) {
    const { theme, contrast } = useTheme();
    const { pathname } = useLocation();
    useEffect(() => {
        setServedRelease(release);
        startReleaseChecks();
        watchOwnReloads();
        initSounds();
        trackMoved();
        installAnalyticsFilter();
        // A link's key, saved for a sign-in that never came, is not kept past its hour.
        forgetReturn(Date.now());
    }, [release]);
    // A public page has nothing in flight, so a stale one reloads as soon as it knows;
    // a sign-in, sign-up or recovery form waits for the next navigation rather than
    // losing what was typed, and the app decides for itself, since an upload may be running.
    const stale = useReleaseStale();
    const lastPath = useRef(pathname);
    const visitedApp = useRef(false);
    useEffect(() => {
        const moved = lastPath.current !== pathname;
        lastPath.current = pathname;
        if (pathname.startsWith('/app')) visitedApp.current = true;
        else if (mayReloadPublicPage({ pathname, moved, visitedApp: visitedApp.current }))
            reloadIfStale(false);
        if (moved && !pathname.startsWith('/app')) void checkRelease();
    }, [pathname, stale]);
    return (
        <html lang="en" className={contrast ? `${theme} hc` : theme}>
            <head>
                <ScriptOnce>{keepSubmits}</ScriptOnce>
                <ScriptOnce>{loadAgainScript}</ScriptOnce>
                <HeadContent />
                {/*
                 * The ground of the chosen appearance, or one per scheme when it follows the
                 * computer's; ThemeColor then keeps them equal to what the page paints.
                 */}
                {theme === 'light' || theme === 'dark' ? (
                    <meta name="theme-color" content={theme === 'dark' ? '#000000' : '#f3f4f8'} />
                ) : (
                    <>
                        <meta
                            name="theme-color"
                            media="(prefers-color-scheme: light)"
                            content="#f3f4f8"
                        />
                        <meta
                            name="theme-color"
                            media="(prefers-color-scheme: dark)"
                            content="#000000"
                        />
                    </>
                )}
            </head>
            <body>
                <ThemeColor />
                <MotionProvider>
                    <TooltipProvider delay={0} closeDelay={0}>
                        <Toaster>{children}</Toaster>
                        <NewPhraseGate />
                    </TooltipProvider>
                </MotionProvider>
                <Scripts />
            </body>
        </html>
    );
}
