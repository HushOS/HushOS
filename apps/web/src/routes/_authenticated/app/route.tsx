import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { authClient } from '@/lib/auth/auth-client';
import { answerPushes } from '@/lib/account/web-push';
import { useAuthView, useSigningOut } from '@/lib/auth/auth-view';
import { createFileRoute, Outlet, useRouter } from '@tanstack/react-router';
import { AppSidebar } from '@/components/app/app-sidebar';
import { SearchButton } from '@/components/app/search-button';
import { DeviceControl, openDeviceDialog } from '@/components/account/device-control';
import { AccountDialogs } from '@/components/app/user-menu';
import { NavigationBar } from '@/components/app/navigation-bar';
import { BarTitle } from '@/components/app/page-title';
import { ApprovalBanner } from '@/components/account/device-approvals';
import { NotificationsAsk } from '@/components/account/notifications-ask';
import { ReleaseNotice } from '@/components/app/release-notice';
import { CollisionDialog } from '@/components/drive/dialogs/collision-dialog';
import { DriveRuntime } from '@/components/drive/drive-shell';
import { CommandCenter } from '@/components/drive/command-palette';
import { StorageFullDialog } from '@/components/drive/dialogs/storage-full-dialog';
import { TransfersPanel } from '@/components/drive/transfers-panel';
import { InterruptedRuns } from '@/components/drive/interrupted-runs';
import { Spinner } from '@/components/shared/motion';
import { Alert, AlertAction, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar';
import { billingApi } from '@/lib/billing/billing-api';
import { usePageRestored } from '@/lib/platform/page-restore';
import {
    billingQueryOptions,
    catalogueQueryOptions,
    localeHintQueryOptions,
    storageQueryOptions,
} from '@/lib/billing/queries';
import { capabilitiesQueryOptions, familiesQueryOptions } from '@/lib/families/families-shell';
import { firstLanding } from '@/lib/families/family-signup';
import { sessionQueryOptions } from '@/lib/auth/session';
import { useIsTablet } from '@/hooks/use-mobile';
import { passesThrough } from '@/lib/platform/own-keys';
import { getSidebarStateServerFn } from '@/lib/platform/theme';
import { bindContactsToQueries } from '@/lib/trust/contacts';
import { bindTransfersToQueries, guardUnloadWhileUploading } from '@/lib/drive/transfers/transfers';

export const Route = createFileRoute('/_authenticated/app')({
    loader: () => getSidebarStateServerFn(),
    headers: () => ({
        'Cache-Control': 'private, no-store',
        Vary: 'Cookie',
        'Referrer-Policy': 'no-referrer',
    }),
    head: () => ({ meta: [{ name: 'robots', content: 'noindex' }] }),
    // The sidebar cookie is read once, for the first render. Never stale, so a click on
    // the page already open does not go back to the server for it; gcTime 0 still drops
    // it on leaving /app, so the next sign-in reads it afresh.
    staleTime: Infinity,
    gcTime: 0,
    component: AppLayout,
});

function AppLayout() {
    const router = useRouter();
    const { user } = Route.useRouteContext();
    // Open or closed as the person last chose (the cookie). Until they choose, the width decides:
    // the icon rail between a phone and a desk (768 to 1023px), where the full sidebar would
    // squeeze the page to about 500px, and open on a desk. A phone uses the sheet either way.
    const savedSidebar = Route.useLoaderData();
    const [sidebarChoice, setSidebarChoice] = useState(savedSidebar);
    const tablet = useIsTablet();
    const sidebarOpen = sidebarChoice ?? !tablet;
    const queryClient = router.options.context.queryClient;
    const lockRevision = useAuthView((state) => state.lockRevision);
    const rememberError = useAuthView((state) => state.rememberError);
    const unlocked = useAuthView((state) => state.unlockedUserId === user.id);
    const [setupError, setSetupError] = useState('');
    const [checkingOut, setCheckingOut] = useState(false);
    // Back from Polar's checkout: show the app, not "Taking you to checkout…".
    usePageRestored(() => setCheckingOut(false));
    // The session, re-read on focus and once a minute, so a lock or an account
    // change in another tab is noticed here. The reading is a query; acting on it
    // is the effect below. A first empty answer is looked at once more after a
    // moment, since another tab may be between revoking sessions and signing in.
    const session = useQuery({
        ...sessionQueryOptions,
        staleTime: 0,
        refetchInterval: 60_000,
        refetchOnWindowFocus: true,
    });
    const secondLook = useRef(false);
    useEffect(() => {
        if (session.data === undefined || authClient.isAuthenticating()) return;
        const current = session.data;
        if (!current && !secondLook.current) {
            secondLook.current = true;
            const timer = window.setTimeout(() => void session.refetch(), 1_500);
            return () => window.clearTimeout(timer);
        }
        secondLook.current = false;
        if (
            !current ||
            current.id !== user.id ||
            current.credentialVersion !== user.credentialVersion
        ) {
            authClient.resync();
            queryClient.clear();
            void router.invalidate();
        } else void authClient.restore(current, { validated: true }).catch(() => {});
        // Every fresh reading is acted on, even one equal to the last.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [session.data, session.dataUpdatedAt, router, queryClient, user.id, user.credentialVersion]);
    const seenLockRevision = useRef(lockRevision);
    const latestUser = useRef(user);
    useEffect(() => {
        latestUser.current = user;
    }, [user]);
    // A push to this browser asks an open tab for its words (public/push-sw.js): answer it here,
    // open what a tapped notice is about, and keep the server's copy of the subscription current.
    useEffect(() => answerPushes(user.id, (url) => router.history.push(url)), [router, user.id]);
    useEffect(() => {
        const validated = seenLockRevision.current === lockRevision;
        seenLockRevision.current = lockRevision;
        void authClient.restore(latestUser.current, { validated }).catch(() => {});
    }, [user.id, user.credentialVersion, lockRevision]);
    // First landing: finish account setup, send a new account to save its recovery
    // phrase, and a signup from the pricing page straight on to checkout, or, for a family
    // tier, to Create a family with it.
    useEffect(() => {
        let active = true;
        const current = latestUser.current;
        // Where the person was as this began: a landing never moves them from a place they went to.
        const from = router.state.location.href;
        // A session from before devices, or one whose registration failed, describes its device
        // now (docs/devices-design.md); never in the way of the page.
        void authClient.ensureDevice(current).catch(() => {});
        void authClient
            .restore(current, { validated: true })
            .then(() => authClient.initializeAccount(current))
            .then(async (needsBackup) => {
                if (!active) return;
                if (needsBackup)
                    await router.navigate({ to: '/setup/recovery-key', replace: true });
                await queryClient.invalidateQueries(storageQueryOptions);
                const landing = await firstLanding({
                    summary: () => queryClient.fetchQuery(billingQueryOptions),
                    capabilities: () => queryClient.fetchQuery(capabilitiesQueryOptions),
                    catalogue: () => queryClient.fetchQuery(catalogueQueryOptions),
                    hint: () => queryClient.fetchQuery(localeHintQueryOptions),
                    families: () => queryClient.fetchQuery(familiesQueryOptions(current.id)),
                    // By the server, and in the summary kept here, which the next landing reads.
                    forget: async () => {
                        await billingApi.forgetIntendedFamily();
                        queryClient.setQueryData(
                            billingQueryOptions.queryKey,
                            (summary) => summary && { ...summary, intendedFamily: null },
                        );
                    },
                    stillHere: () => active && router.state.location.href === from,
                    log: (message, error) => console.error(message, error),
                });
                if (!active) return;
                if (landing.kind === 'go') {
                    await router.navigate({ ...landing.to, replace: true });
                    return;
                }
                if (landing.kind !== 'checkout') return;
                setCheckingOut(true);
                try {
                    const { url } = await billingApi.checkout(landing.plan);
                    if (url) {
                        window.location.assign(url);
                        return;
                    }
                } catch {
                    /* Fall through to the billing page, which retries and shows the error. */
                }
                if (active)
                    await router.navigate({
                        to: '/app/settings/storage',
                        search: { plan: landing.plan },
                        replace: true,
                    });
            })
            .catch(() => {
                if (active) setSetupError('Reload the page to try again.');
            });
        return () => {
            active = false;
        };
    }, [user.id, user.credentialVersion, router, queryClient]);
    // Uploads outlive any page under /app; the panel and the unload guard live here.
    useEffect(() => {
        bindTransfersToQueries(queryClient);
        bindContactsToQueries(queryClient);
        guardUnloadWhileUploading();
    }, [queryClient]);
    return (
        <SidebarProvider
            open={sidebarOpen}
            onOpenChange={setSidebarChoice}
            auto={sidebarChoice === null}
            style={{ '--sidebar-width': '15rem' } as CSSProperties}
        >
            <NavigationBar />
            <SigningOutCover />
            <AppSidebar user={user} />
            {/*
             * The panel every page sits in. On a desk-sized screen it keeps its place, a margin
             * of ground on three sides, and the page scrolls inside it; on a phone it is
             * full-bleed and the window scrolls as usual.
             */}
            <SidebarInset className="min-w-0 bg-panel md:my-2.5 md:mr-2.5 md:h-[calc(100svh-1.25rem)] md:overflow-hidden md:rounded-xl md:border md:border-rule">
                {/*
                 * Below a desk the sidebar is a rail or a sheet, so a compact bar keeps the menu
                 * and search in reach. On a phone it holds the page's title too, between them. On a desk the sidebar's brand line holds search, and the
                 * page's own header starts the sheet. The account menu is the sidebar's last row.
                 */}
                <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-1 bg-panel px-3 sm:px-5 md:px-8 lg:hidden">
                    {/* The sheet on a phone; on a tablet it opens or folds the rail. A desk has the rail's edge and Mod+B. */}
                    <SidebarTrigger
                        aria-label="Menu"
                        size="icon"
                        className="-ml-2 text-muted-foreground hover:text-foreground"
                    />
                    <BarTitle />
                    <div className="flex-1 max-md:hidden" />
                    <SearchButton className="-mr-0.5" />
                </header>
                <div
                    data-scroll-restoration-id="app-sheet"
                    className="flex min-h-0 min-w-0 flex-1 flex-col scroll-pb-[var(--selection-room,0px)] md:overflow-x-hidden md:overflow-y-auto"
                >
                    <ReleaseNotice />
                    {/* Keyed by account: another account signed in here starts from its own answer. */}
                    <NotificationsAsk key={user.id} userId={user.id} />
                    {/* Another device asking this one to confirm a sign-in or a change (two-step design 12). */}
                    <ApprovalBanner key={`approvals-${user.id}`} />
                    {(rememberError || setupError) && (
                        <div className="flex flex-col gap-3 border-b border-rule px-5 py-4 sm:px-6">
                            {/*
                             * Unlocked, remembering failed: nothing to do now. Locked, the saved
                             * sign-in didn't open: say so and offer Unlock where it is read.
                             */}
                            {rememberError && unlocked && (
                                <Alert variant="warning">
                                    <AlertTitle>
                                        HushOS couldn’t stay unlocked on this browser
                                    </AlertTitle>
                                    <AlertDescription>
                                        You’ll be asked for your password next time you open it
                                        here.
                                    </AlertDescription>
                                </Alert>
                            )}
                            {rememberError && !unlocked && (
                                <Alert variant="warning">
                                    <AlertTitle>
                                        HushOS didn’t open on its own on this browser
                                    </AlertTitle>
                                    <AlertDescription>
                                        Enter your password to open your files here again.
                                    </AlertDescription>
                                    <AlertAction>
                                        <Button onClick={openDeviceDialog}>Unlock</Button>
                                    </AlertAction>
                                </Alert>
                            )}
                            {setupError && (
                                <Alert variant="destructive">
                                    <AlertTitle>Your account didn’t finish setting up</AlertTitle>
                                    <AlertDescription>{setupError}</AlertDescription>
                                </Alert>
                            )}
                        </div>
                    )}
                    {/* On a desk, with no bar above it, room before the page's own header. */}
                    <div aria-hidden="true" className="hidden h-7 shrink-0 lg:block" />
                    {checkingOut ? (
                        <div className="flex flex-1 items-center justify-center px-5 py-16">
                            <div className="flex flex-col items-center gap-4 text-center">
                                <Spinner className="size-4 text-muted-foreground" />
                                <p className="text-sm text-muted-foreground">
                                    Your account is ready. Taking you to checkout for the plan you
                                    chose…
                                </p>
                            </div>
                        </div>
                    ) : (
                        <Outlet />
                    )}
                </div>
            </SidebarInset>
            <DriveRuntime user={user} />
            <TransfersPanel />
            <InterruptedRuns />
            <StorageFullDialog />
            <CollisionDialog />
            <CommandCenter user={user} />
            {/* The lock and unlock dialogs; the account menu and the palette open them. */}
            <AccountDialogs user={user} />
            <DeviceControl
                user={user}
                onUnlocked={() => queryClient.invalidateQueries(storageQueryOptions)}
            />
        </SidebarProvider>
    );
}

/*
 * While signing out the page takes no keys: a shortcut would act on what is leaving. Signing out
 * from the palette or a Drive that didn't open leaves no busy control on screen, so the page also
 * dims and takes no clicks until the sign-in page replaces it.
 */
function SigningOutCover() {
    const { held, dim } = useSigningOut();
    useEffect(() => {
        if (!held) return;
        const swallow = (event: KeyboardEvent) => {
            // Moving focus, Escape and reloading stay the person's own.
            if (passesThrough(event)) return;
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        for (const type of ['keydown', 'keypress', 'keyup'] as const)
            window.addEventListener(type, swallow, { capture: true });
        return () => {
            for (const type of ['keydown', 'keypress', 'keyup'] as const)
                window.removeEventListener(type, swallow, { capture: true });
        };
    }, [held]);
    if (!dim) return null;
    return (
        <div className="fixed inset-0 z-50 bg-scrim transition-opacity duration-150 starting:opacity-0">
            <output className="sr-only">Signing out</output>
        </div>
    );
}
