import { closeNoticesWithSession } from '@/lib/account/session-notices';
import type { SessionUser } from '@hushos/auth/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
    createContext,
    useContext,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    type ReactNode,
} from 'react';
import { useRouter } from '@tanstack/react-router';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { FirstPaintContext } from '@/components/drive/first-paint';
import { Spinner } from '@/components/shared/motion';
import { UnlockDevice } from '@/components/auth/unlock-device';
import { authClient } from '@/lib/auth/auth-client';
import { useAuthView } from '@/lib/auth/auth-view';
import { ContactFlowHost } from '@/components/drive/sharing/contact-flow';
import { KeptEdits } from '@/components/drive/viewers/kept-edits';
import { backfillOwnConsent, bindContactsToQueries, trustedSigners } from '@/lib/trust/contacts';
import {
    closeSpaces,
    driveClient,
    driveError,
    driveKeys,
    driveOpenQueryOptions,
    onSpaceForgotten,
    watchOutgoing,
} from '@/lib/drive/drive';
import { familiesSyncAllKey } from '@/lib/families/families-keys';
import { capabilitiesQueryOptions } from '@/lib/families/families-shell';
import { forgetSpaceReads } from '@/lib/drive/forget-space';
import { settleReplacedPhotoKey } from '@/lib/drive/backup-here';
import { useChangeFeed } from '@/lib/drive/feed';
import { watchArrivals } from '@/lib/drive/arrivals';
import { watchKept } from '@/lib/drive/kept-items';
import { preloadViewers } from '@/lib/viewers/preload';
import { resumePendingRotation } from '@/lib/drive/rotation';
import { prepareDownloads } from '@/lib/drive/transfers/downloads';
import { forgetPreviews } from '@/lib/viewers/previews';
// The live runs only: the save path's engine comes in with the first editor or tool that saves.
import { lockRuns as lockSaveRuns } from '@hushos/drive/save-runs-live';
import { cancelAllToolRuns } from '@/lib/tools/active';
import { lookForInterrupted } from '@/lib/drive/runs/interrupted-runs';
import { forgetThumbnails } from '@/lib/viewers/thumbnails';
import { restoreSharedTransfers, restoreTransfers } from '@/lib/drive/transfers/transfers';
import { passesThrough } from '@/lib/platform/own-keys';
import { leaveApp } from '@/lib/auth/sign-out';
import { cue } from '@/lib/platform/sounds';
import { markOpen } from '@/lib/drive/open-marks';

/*
 * Every Drive page needs the account key unlocked on this device and
 * the workspace key opened in the worker. This gate does both, once, and hands
 * the root down; the pages inside never think about keys. Its own states sit in
 * the middle of the page, where an empty folder would be.
 */

export type DriveContextValue = { userId: string; workspaceId: string; rootId: string };
const DriveContext = createContext<DriveContextValue | null>(null);

export function useDrive() {
    const value = useContext(DriveContext);
    if (!value) throw new Error('useDrive must be used inside DriveShell.');
    return value;
}

/*
 * What Drive keeps running while the app is open, mounted once in the app
 * layout rather than in every page: the change feed, the transfer journal,
 * an unfinished rotation, the catalogue build, families' outbox and sync, and
 * the lock that empties them. Pages come and go beneath it without starting
 * any of that again.
 */
export function DriveRuntime({ user }: { user: SessionUser }) {
    const unlockedUser = useAuthView((state) => state.unlockedUserId);
    const unlocked = unlockedUser === user.id;
    // A lock wipes every key in the worker. Forget the open workspace and the cached
    // listings with it, so unlocking unwraps everything again instead of trusting
    // names that were decrypted under keys the worker no longer holds.
    const queryClient = useQueryClient();
    // Pins a share, rotation or open follows behind the scenes reach People at once.
    bindContactsToQueries(queryClient);
    useEffect(closeNoticesWithSession, []);
    const wasUnlocked = useRef(false);
    useEffect(() => {
        if (unlocked) {
            wasUnlocked.current = true;
            return;
        }
        if (!wasUnlocked.current) return;
        driveClient.close();
        closeSpaces();
        forgetThumbnails();
        forgetPreviews();
        // No tool goes on parsing decrypted bytes past the lock, and no result of one, finished
        // or not, stays in memory waiting for upload.
        cancelAllToolRuns();
        // Nor does a save run keep a result, paused or completing, past it: each stops and cleans up.
        void lockSaveRuns();
        void queryClient.resetQueries({ queryKey: driveKeys.all });
        // The worker forgot every family's chain and folder keys too: each family is checked again.
        void queryClient.resetQueries({ queryKey: ['families'] });
    }, [unlocked, queryClient]);
    // A family wiped from this device, or a folder it no longer has: what was read of it goes too.
    useEffect(
        () =>
            onSpaceForgotten((workspaceId, knows) =>
                forgetSpaceReads(queryClient, workspaceId, knows),
            ),
        [queryClient],
    );
    const opened = useQuery({ ...driveOpenQueryOptions(user.id), enabled: unlocked });
    // How long the drive took to open (open-marks.ts): here, where it opens on every page, Account and Billing too.
    useEffect(() => {
        if (unlocked) markOpen('open:unlocked');
    }, [unlocked]);
    useEffect(() => {
        if (opened.isSuccess) markOpen('open:drive-opened');
    }, [opened.isSuccess]);
    // Who may have written what Drive lists (the pins, judged with this device's guard), worked
    // out as soon as the account unlocks, beside the workspace and the first listing: that
    // listing checks every row against it, and would otherwise only start reading the settings
    // once it has the rows. The settings read here serves the other readers of the open too.
    useEffect(() => {
        if (unlocked) void trustedSigners(user.id).catch(() => {});
    }, [unlocked, user.id]);
    // The family's folders from this device's copy, before anything is asked of the server.
    useEffect(() => {
        if (unlocked)
            void import('@/lib/families/device-family')
                .then(({ drawFromDevice }) => drawFromDevice(user.id))
                .catch(() => {});
    }, [unlocked, user.id]);
    const workspaceId = opened.data?.workspaceId;
    useChangeFeed(workspaceId ?? null, opened.data?.changeSeq ?? 0);
    // What others' moves and renames replaced, looked at in the background as a feed says there is some.
    useEffect(() => {
        if (workspaceId) return watchKept(queryClient);
    }, [workspaceId, queryClient]);
    // What came through this person's links that let people add files.
    useEffect(() => {
        if (workspaceId) return watchArrivals(queryClient);
    }, [workspaceId, queryClient]);
    useEffect(() => watchOutgoing(queryClient), [queryClient]);
    // The drive may be drawn from the workspace this device kept; when the server's turns out
    // another (a new grant or top folder), or refuses it, what was drawn is drawn again.
    useEffect(
        () =>
            driveClient.subscribeWorkspace((news) => {
                if ('opened' in news)
                    queryClient.setQueryData(driveKeys.open(user.id), news.opened);
                else void queryClient.resetQueries({ queryKey: driveKeys.open(user.id) });
                void queryClient.invalidateQueries({ queryKey: ['drive', 'folder'] });
            }),
        [queryClient, user.id],
    );
    useEffect(() => {
        if (!workspaceId) return;
        // The catalogue: the tree mirrored on this device and opened, resumed from wherever it stopped.
        void driveClient.buildCatalogue(workspaceId);
        prepareDownloads();
        // Every viewer and grammar, at idle: what is fetched no longer says what was opened.
        preloadViewers();
        // What writes, seals or signs waits for the server's workspace and the identity
        // (DriveClient.ready), never the first draw; tried again while it can't be had.
        let stopped = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const resume = () =>
            void driveClient.ready().then(
                () => {
                    // The server answered with another drive than the one drawn: its own effect
                    // restores what is its.
                    if (stopped || driveClient.workspace?.workspaceId !== workspaceId) return;
                    void restoreTransfers(workspaceId);
                    void restoreSharedTransfers();
                    // A tool's save a closed tab left behind: offered to delete or keep.
                    void lookForInterrupted(queryClient);
                    resumePendingRotation(queryClient);
                    // Shares sealed to a contact's keys before a succession this person followed,
                    // or to keys of their own they replaced, are sealed again. Nothing here follows
                    // a contact's served keys: only the person's own Check again does.
                    void driveClient.upgradeShares().catch(() => {});
                    // Tried again the next time Drive opens.
                    void settleReplacedPhotoKey(user.id).catch(() => {});
                    // Consent for this account's own earlier key replacements that went up without
                    // it: families check it on the links they follow (docs/groups-server.md 5).
                    void backfillOwnConsent(user.id).catch(() => {});
                },
                () => {
                    if (!stopped) timer = setTimeout(resume, 10_000);
                },
            );
        resume();
        return () => {
            stopped = true;
            clearTimeout(timer);
        };
    }, [workspaceId, queryClient, user.id]);
    // Families, app-wide: what the outbox holds is sent again and every family synced, so a
    // change made on another page (or before a reload) lands, and family folders open checked.
    // Only on a server that serves families, and the families layer loads only then (the
    // capability comes from lib/families/families-shell, which stays off that layer).
    const capabilities = useQuery({
        ...capabilitiesQueryOptions,
        enabled: workspaceId !== undefined,
    });
    /* Polls in a row that still found a key change walking: each waits longer. */
    const walkPolls = useRef(0);
    useQuery({
        // Account → Family (/app/family) reads the same query for its notices: this pass empties
        // the outbox before any family page syncs, so they would be lost otherwise.
        queryKey: familiesSyncAllKey(user.id),
        // Each pass also does what is due in each family, and walks key changes, in the background.
        queryFn: async () => {
            const { syncFamilies, afterMembershipChange } = await import('@/lib/families/families');
            return syncFamilies(user.id, {
                onChanged: () =>
                    void queryClient.invalidateQueries({ queryKey: ['families', user.id] }),
                // The sidebar's family, its Trash and the account's storage follow a removal found here.
                onGone: () => void afterMembershipChange(queryClient, user.id, { listOnly: true }),
            });
        },
        enabled: unlocked && workspaceId !== undefined && capabilities.data?.groups === true,
        staleTime: 60_000,
        refetchOnWindowFocus: true,
        // While a key change walks a family folder, checked again every so often: a walk that
        // stopped resumes, and pages see it end.
        refetchInterval: (query) => {
            const results = query.state.data?.results;
            const walking =
                results !== undefined &&
                [...results.values()].some(
                    (result) =>
                        'areas' in result &&
                        result.areas.some((area) => area.view.rotation !== null),
                );
            if (!walking) {
                walkPolls.current = 0;
                return false;
            }
            // Twice as long each time a run is still there, up to ten minutes.
            walkPolls.current++;
            return Math.min(10 * 60_000, 30_000 * 2 ** (walkPolls.current - 1));
        },
        retry: false,
    });
    return null;
}

/* Keys for what sits around the hidden page rather than in it (see DriveShell). */
function outsidePage(event: KeyboardEvent) {
    const key = event.key.toLowerCase();
    if (((event.metaKey || event.ctrlKey) && key === 'k') || key === '/') return true;
    return (
        event.target instanceof Element &&
        event.target.closest(
            '[role=dialog], [role=alertdialog], [role=menu], [role=listbox], [data-slot=command]',
        ) !== null
    );
}

/* Which account and lock the drive was last shown for in this page load (see DriveShell). */
let paintedFor: string | null = null;

export function DriveShell({ user, children }: { user: SessionUser; children: ReactNode }) {
    const unlockedUser = useAuthView((state) => state.unlockedUserId);
    const restoring = useAuthView((state) => state.restoring);
    const unlocked = unlockedUser === user.id;
    const lockRevision = useAuthView((state) => state.lockRevision);
    // Saved device access is tried before anything is called locked, so a refresh
    // shows "opening" and then the folder, never a flash of the unlock form. A
    // query, so the attempt is made once per account, credential and lock, and
    // its settling is the flag, not a state of this component's own.
    const restored = useQuery({
        queryKey: ['auth', 'restore', user.id, user.credentialVersion, lockRevision],
        queryFn: () =>
            authClient.restore(user, { validated: true }).then(
                () => true,
                () => false,
            ),
        staleTime: Infinity,
        retry: false,
    });
    const attempted = restored.isFetched;
    // The same query the runtime holds open: no second request, no second open.
    const opened = useQuery({ ...driveOpenQueryOptions(user.id), enabled: unlocked });
    const router = useRouter();
    const [signOutFailed, setSignOutFailed] = useState(false);
    async function signOut() {
        setSignOutFailed(false);
        try {
            await leaveApp(router, { dim: true });
        } catch {
            // Locked here and still signed in: the locked screen says so beside Unlock.
            cue('error');
            setSignOutFailed(true);
        }
    }

    // The page is mounted under "Opening your files" as soon as the drive is open, and shown
    // once its placeholders are gone (first-paint.ts): one step from the line to the list. Once
    // per page load, account and lock: back from Account or Billing, the page shows at once.
    const ready = unlocked && opened.isSuccess;
    const paintKey = `${user.id}:${lockRevision}`;
    const [painted, setPainted] = useState(() => paintedFor === paintKey);
    // Locked again: the next unlock opens in one step too.
    if (!ready && painted) setPainted(false);
    useEffect(() => {
        if (painted) paintedFor = paintKey;
    }, [painted, paintKey]);
    // Past the line's "Still opening": the page shows as it is, placeholders and all, rather
    // than stay hidden behind a list that may never come (offline, a stuck worker).
    const [late, setLate] = useState(false);
    const [markLate] = useState(() => () => setLate(true));
    const holds = useRef(0);
    const [settle] = useState(() => () => {
        // After the commit that let a placeholder go: one that took its place holds on.
        queueMicrotask(() => {
            if (holds.current === 0) setPainted(true);
        });
    });
    const [hold] = useState(() => () => {
        holds.current++;
        return () => {
            holds.current--;
            settle();
        };
    });
    if (ready && !painted && late) setPainted(true);
    // After every render until the page shows: its placeholders have registered by now.
    useLayoutEffect(() => {
        if (ready && !painted) settle();
    });
    const opening = unlocked ? opened.isPending || (ready && !painted) : restoring || !attempted;
    if (!opening && late) setLate(false);
    // The hidden page takes no keys: a shortcut would open a dialog over the line, or act on a
    // list nobody can see. Window capture runs before TanStack Hotkeys' document listeners.
    // Defaults still happen (typing, Enter on a link); moving focus, Escape and reloading pass,
    // and so does what the app around the page owns: the palette (and the keys that open it),
    // menus, list boxes and dialogs, whose handlers also listen above the page.
    const hidden = ready && !painted;
    useEffect(() => {
        if (!hidden) return;
        const swallow = (event: KeyboardEvent) => {
            if (passesThrough(event) || outsidePage(event)) return;
            event.stopImmediatePropagation();
        };
        for (const type of ['keydown', 'keypress'] as const)
            window.addEventListener(type, swallow, { capture: true });
        return () => {
            for (const type of ['keydown', 'keypress'] as const)
                window.removeEventListener(type, swallow, { capture: true });
        };
    }, [hidden]);

    let body: ReactNode = null;
    if (!unlocked) {
        if (!opening)
            body = (
                <Centered>
                    <h1 className="text-[26px] leading-tight font-extrabold tracking-[-0.03em]">
                        HushOS is locked here
                    </h1>
                    <p className="mt-1.5 text-[15px] text-muted-foreground">
                        Enter your password to open your files on this browser.
                    </p>
                    {signOutFailed && (
                        <Alert variant="destructive" className="mt-5 text-left">
                            <AlertDescription>
                                Signing out didn’t finish. Check your connection, then try again.
                            </AlertDescription>
                        </Alert>
                    )}
                    <UnlockDevice user={user} className="mt-5 w-full" />
                </Centered>
            );
    } else if (opened.isError)
        body = (
            <Centered>
                <h1 className="text-[26px] leading-tight font-extrabold tracking-[-0.03em]">
                    Your files didn’t open
                </h1>
                <p className="mt-1.5 text-[15px] text-muted-foreground">
                    {driveError(opened.error)}
                </p>
                {signOutFailed && (
                    <Alert variant="destructive" className="mt-5 text-left">
                        <AlertDescription>
                            Signing out didn’t finish. Check your connection, then try again.
                        </AlertDescription>
                    </Alert>
                )}
                <div className="mt-5 flex gap-2">
                    <Button onClick={() => void opened.refetch()}>Try again</Button>
                    <Button variant="ghost" onClick={() => void signOut()}>
                        Sign out
                    </Button>
                </div>
            </Centered>
        );
    else if (opened.isSuccess)
        body = (
            <DriveContext.Provider
                value={{
                    userId: user.id,
                    workspaceId: opened.data.workspaceId,
                    rootId: opened.data.root.id,
                }}
            >
                <FirstPaintContext.Provider value={painted ? null : hold}>
                    {/* The same element hidden and shown, so the page is not mounted twice. */}
                    <div className={painted ? 'contents' : 'hidden'}>{children}</div>
                </FirstPaintContext.Provider>
                <ContactFlowHost userId={user.id} />
                <KeptEdits />
            </DriveContext.Provider>
        );
    // The line stays in one place in the tree from the restore to the list, so it is drawn once.
    return (
        <>
            {opening && <Opening onLate={markLate} />}
            {body}
        </>
    );
}

function Centered({ children }: { children: ReactNode }) {
    return (
        <div className="flex flex-1 items-center justify-center px-5 py-16 sm:px-8">
            <div className="flex w-full max-w-[380px] flex-col items-start">{children}</div>
        </div>
    );
}

/*
 * One line while the account and the files open, and after a few seconds a
 * second that says it is still going. Which step is slow is not something a
 * person can act on, so it is not named.
 */
function Opening({ onLate }: { onLate: () => void }) {
    const [late, setLate] = useState(false);
    useEffect(() => {
        const timer = setTimeout(() => {
            setLate(true);
            onLate();
        }, 4_000);
        return () => clearTimeout(timer);
    }, [onLate]);
    return (
        <div className="flex flex-1 items-center justify-center px-5 py-16 sm:px-8">
            <output className="flex flex-col items-center gap-2 text-center">
                <Spinner className="size-5 text-primary" />
                <span className="text-base font-semibold">Opening your files…</span>
                <span className="h-5 text-sm text-muted-foreground">
                    {late ? 'Still opening' : ''}
                </span>
            </output>
        </div>
    );
}
