import { useQuery } from '@tanstack/react-query';
import { Link, useBlocker, useRouteContext } from '@tanstack/react-router';
import { FlagIcon, PlusIcon, RotateCcwIcon } from 'lucide-react';
import { cn } from 'cn';
import {
    useEffect,
    useId,
    useRef,
    useState,
    useSyncExternalStore,
    type ComponentType,
    type DragEvent,
} from 'react';
import type { AddPage } from '@hushos/drive/add-links-client';
import { SenderName } from '@/components/drive/add-page/sender-name';
import { SendList } from '@/components/drive/add-page/send-list';
import {
    LinkCard,
    LinkGone,
    LinkIncomplete,
    LinkOpening,
    LinkPanel,
    LinkPassword,
    LinkPasswordForm,
    useLinkSecret,
} from '@/components/drive/link-page';
import { Brand } from '@/components/marks/brand';
import { SiteFooter } from '@/components/site/site-header';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Alert, AlertTitle } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import type { ReportPageDialog } from '@/components/drive/dialogs/report-dialog';
import { authClient } from '@/lib/auth/auth-client';
import { createChoices, type Choices } from '@/lib/drive/add-page/choices';
import { createLinkOpener, openingError, type LinkOpener } from '@/lib/drive/add-page/open-link';
import {
    createSender,
    isSending,
    PasswordNeeded,
    wouldLose,
    type Sender,
} from '@/lib/drive/add-page/sender';
import { headline } from '@/lib/drive/add-page/words';
import { addPageApi, driveApi } from '@/lib/drive/drive-api';
import { collectDroppedFiles } from '@/lib/drive/transfers/dropped-files';
import { useOffline } from '@/lib/platform/use-offline';
import { holdPageWhile } from '@/lib/platform/leave-guard';

/*
 * The page of a link that lets people add files, for whoever has it: no account, no session, once,
 * on a phone (docs/editable-links-design.md 10). It never says whose link it is, what is in the
 * folder, or what anybody else sent, and it isn't told.
 */

type Opened = { sender: Sender; choices: Choices; opener: LinkOpener };

export function AddPageScreen({ token }: { token: string }) {
    const secret = useLinkSecret();
    return <AtAddress key={`${token}#${secret ?? ''}`} token={token} secret={secret} />;
}

function AtAddress({ token, secret }: { token: string; secret: string | null | undefined }) {
    const meta = useQuery({
        queryKey: ['add-link', token],
        queryFn: () => addPageApi.open(token),
        retry: false,
        gcTime: 0,
        // What was chosen is on this page: it isn't asked anew behind the person's back.
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
        enabled: Boolean(secret),
    });
    const [opened, setOpened] = useState<Opened | null>(null);
    const [gone, setGone] = useState(false);
    useEffect(() => () => opened?.sender.close(), [opened]);
    // One put on it since the page was asked for.
    const [locked, setLocked] = useState(false);
    const hasPassword = locked || Boolean(meta.data?.link.hasPassword);
    const failed = meta.isError ? openingError(meta.error, false) : null;

    return (
        <div className="flex min-h-dvh">
            <div className="flex min-h-dvh min-w-0 flex-1 flex-col">
                <Header />
                <main className="flex flex-1 flex-col">
                    {secret === null ? (
                        <LinkIncomplete />
                    ) : gone || (meta.isError && failed === null) ? (
                        <LinkGone />
                    ) : failed ? (
                        <CouldNotOpen
                            error={failed}
                            pending={meta.isFetching}
                            onRetry={() => void meta.refetch()}
                        />
                    ) : opened ? (
                        <Adding {...opened} />
                    ) : meta.data && secret ? (
                        <Unlock
                            hasPassword={hasPassword}
                            open={async (password, first) => {
                                const opener = createLinkOpener(authClient.rpc, addPageApi, {
                                    token,
                                    secret,
                                });
                                const page = await opener.open(
                                    password,
                                    // What the server said just now opens it the first time.
                                    first ? meta.data : undefined,
                                );
                                setOpened(startSending(page, opener));
                            }}
                            onLocked={() => setLocked(true)}
                            onGone={() => setGone(true)}
                        />
                    ) : (
                        <LinkOpening />
                    )}
                </main>
                <SiteFooter />
            </div>
            {!opened && !gone && hasPassword && secret && <LinkPanel word="SEND" />}
        </div>
    );
}

/* Not loaded is the line's fault, in every browser's words for it, and asked for again as such. */
const loadReadyFile = () =>
    import('@/lib/drive/add-page/ready-file').catch((cause: unknown) => {
        throw new TypeError('Failed to fetch', { cause });
    });

function startSending(page: AddPage, opener: LinkOpener): Opened {
    // Before the first file, whose turn asks again where this failed.
    void loadReadyFile().catch(() => {});
    const choices = createChoices();
    const sender = createSender({
        page,
        rpc: authClient.rpc,
        ready: (file, how) => loadReadyFile().then(({ readyFile }) => readyFile(file, how)),
        reopen: () => opener.again(),
        from: choices.from,
    });
    return { sender, choices, opener };
}

/* As /s/'s header, without Sign in: nobody needs an account here, and none is told of this link. */
function Header() {
    const { hasSession } = useRouteContext({ from: '__root__' });
    return (
        <header className="flex h-16 shrink-0 items-center justify-between gap-4 border-b border-rule bg-background px-4 sm:px-8">
            <Brand to="/" className="h-9 px-1" />
            <Link
                to={hasSession ? '/app/drive' : '/'}
                className={buttonVariants({ variant: hasSession ? 'outline' : 'ghost' })}
            >
                {hasSession ? 'My files' : 'Get HushOS'}
            </Link>
        </header>
    );
}

function CouldNotOpen({
    error,
    pending,
    onRetry,
}: {
    error: string;
    pending: boolean;
    onRetry: () => void;
}) {
    return (
        <LinkCard>
            <h1 className="text-[22px] font-extrabold tracking-[-0.02em]">
                This link couldn’t be opened
            </h1>
            <p role="alert" className="text-sm text-muted-foreground">
                {error}
            </p>
            <Button variant="outline" size="lg" disabled={pending} onClick={onRetry}>
                <RotateCcwIcon />
                Try again
            </Button>
        </LinkCard>
    );
}

/* Opens the link on this device; with a password, only after it is typed. */
function Unlock({
    hasPassword,
    open,
    onLocked,
    onGone,
}: {
    hasPassword: boolean;
    open: (password: string | null, first: boolean) => Promise<void>;
    onLocked: () => void;
    onGone: () => void;
}) {
    const [pending, setPending] = useState(!hasPassword);
    const [error, setError] = useState('');
    async function attempt(password: string | null, first: boolean) {
        try {
            await open(password, first);
        } catch (cause) {
            const words = openingError(cause, hasPassword);
            if (cause instanceof PasswordNeeded) onLocked();
            else if (words === null) onGone();
            else setError(words);
            setPending(false);
        }
    }
    const again = (password: string | null) => {
        setPending(true);
        setError('');
        void attempt(password, false);
    };
    const started = useRef(false);
    useEffect(() => {
        if (hasPassword || started.current) return;
        started.current = true;
        void attempt(null, true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hasPassword]);
    if (hasPassword)
        return (
            <LinkPassword
                ask="Ask whoever sent you the link for it."
                pending={pending}
                error={error}
                onOpen={again}
            />
        );
    if (error) return <CouldNotOpen error={error} pending={pending} onRetry={() => again(null)} />;
    return <LinkOpening />;
}

function Adding({ sender, choices, opener }: Opened) {
    const state = useSyncExternalStore(sender.subscribe, sender.getState, sender.getState);
    const nameField = useRef<HTMLInputElement>(null);
    const picker = useRef<HTMLInputElement>(null);
    const [badName, setBadName] = useState(false);
    const [over, setOver] = useState(false);
    const [newPassword, setNewPassword] = useState({ pending: false, error: '' });
    const gone = state.pause?.why === 'gone';
    const title = headline(state, useOffline());

    // A tab closed or reloaded with files still to send asks first, as a link on the page does (Leaving).
    useEffect(() => holdPageWhile(() => wouldLose(sender.getState())), [sender]);
    useScreenOn(isSending(state));

    function add(files: File[]) {
        if (files.length && !gone) sender.add(files, { keepLocation: choices.keepLocation() });
    }
    async function dropped(event: DragEvent) {
        // Text let go over the name's field is the field's.
        if (!event.dataTransfer.types.includes('Files')) return;
        event.preventDefault();
        setOver(false);
        if (badName) return nameField.current?.focus();
        // A folder's files too: they arrive side by side, since a link takes files alone.
        try {
            const { files } = await collectDroppedFiles([...event.dataTransfer.items]);
            add(files.map(({ file }) => file));
        } catch {
            toast.add({
                type: 'error',
                title: 'Couldn’t read that folder',
                description: 'Nothing from it was added. Try again, or choose the files.',
            });
        }
    }

    return (
        <div
            className="flex flex-1 flex-col"
            onDragOver={(event) => {
                if (!event.dataTransfer.types.includes('Files')) return;
                event.preventDefault();
                setOver(true);
            }}
            onDragLeave={(event) => {
                if (!event.currentTarget.contains(event.relatedTarget as Node | null))
                    setOver(false);
            }}
            onDrop={(event) => void dropped(event)}
        >
            <div className="mx-auto flex w-full max-w-[600px] flex-1 flex-col gap-8 px-4 py-8 sm:px-8 sm:py-14">
                <div className="flex flex-col gap-3">
                    <h1 className="text-[22px] leading-tight font-extrabold tracking-[-0.03em] text-balance wrap-anywhere sm:text-[28px]">
                        <bdi>{state.title || 'Add files'}</bdi>
                    </h1>
                    <p className="text-[15px] leading-relaxed text-pretty text-muted-foreground">
                        People with access to the folder can open what you send and see your name.
                        HushOS isn’t asking for it.
                    </p>
                </div>
                {!gone && (
                    <div className="flex flex-col gap-5">
                        <SenderName
                            field={nameField}
                            onName={(name, wrong) => {
                                choices.setFrom(name);
                                setBadName(wrong);
                            }}
                        />
                        <LeaveOutLocation
                            onChange={(leaveOut) => choices.setKeepLocation(!leaveOut)}
                        />
                        <input
                            ref={picker}
                            type="file"
                            multiple
                            hidden
                            onChange={(event) => {
                                const files = [...(event.currentTarget.files ?? [])];
                                event.currentTarget.value = '';
                                add(files);
                            }}
                        />
                        <Button
                            size="lg"
                            className={cn(
                                'h-12 w-full text-base',
                                over && 'outline-2 outline-offset-2 outline-ring outline-solid',
                            )}
                            onClick={() => {
                                // Not sent without the name the person is still typing.
                                if (badName) nameField.current?.focus();
                                else picker.current?.click();
                            }}
                        >
                            <PlusIcon />
                            {over ? 'Drop to add' : 'Add files'}
                        </Button>
                    </div>
                )}
                {/* Here from the start: a region that comes with its words isn't read out everywhere. */}
                <output className="sr-only">{state.items.length > 0 && title}</output>
                {(state.items.length > 0 || gone) && (
                    <SendList state={state} title={title} sender={sender}>
                        <Alert variant="warning">
                            <AlertTitle>This link has a new password</AlertTitle>
                            <div className="mt-2 max-w-80 text-foreground group-has-[>svg]/alert:col-start-2">
                                <LinkPasswordForm
                                    {...newPassword}
                                    onOpen={(password) => {
                                        setNewPassword({ pending: true, error: '' });
                                        opener.open(password).then(
                                            (again) => {
                                                setNewPassword({ pending: false, error: '' });
                                                sender.resume(again);
                                            },
                                            (error: unknown) =>
                                                setNewPassword({
                                                    pending: false,
                                                    error:
                                                        openingError(error, true) ??
                                                        'This link no longer works.',
                                                }),
                                        );
                                    }}
                                />
                            </div>
                        </Alert>
                    </SendList>
                )}
                {!gone && <ReportPage sender={sender} />}
                <Leaving sender={sender} />
            </div>
        </div>
    );
}

function LeaveOutLocation({ onChange }: { onChange: (leaveOut: boolean) => void }) {
    const id = useId();
    const [on, setOn] = useState(true);
    return (
        <label
            htmlFor={id}
            className="flex min-h-11 cursor-pointer items-center justify-between gap-4 text-[15px] font-medium"
        >
            Leave out location
            <Switch
                id={id}
                checked={on}
                onCheckedChange={(value) => {
                    setOn(value);
                    onChange(value);
                }}
            />
        </label>
    );
}

type ReportProps = Parameters<typeof ReportPageDialog>[0];
function ReportPage({ sender }: { sender: Sender }) {
    const { hasSession } = useRouteContext({ from: '__root__' });
    const [reporting, setReporting] = useState(false);
    // The page as it was when somebody asked to report it: another may be opened behind the dialog.
    const [page, setPage] = useState<AddPage | null>(null);
    const [Dialog, setDialog] = useState<ComponentType<ReportProps> | null>(null);
    async function report() {
        setPage(sender.page());
        try {
            const { ReportPageDialog } = await import('@/components/drive/dialogs/report-dialog');
            setDialog(() => ReportPageDialog);
            setReporting(true);
        } catch {
            // Its own failure: what is being sent goes on.
            toast.add({ type: 'error', title: 'Couldn’t open the report. Try again.' });
        }
    }
    return (
        <div className="mt-auto flex justify-center pt-4">
            <Button variant="ghost" className="text-muted-foreground" onClick={() => void report()}>
                <FlagIcon />
                Report this page
            </Button>
            {Dialog && page && (
                <Dialog
                    signedIn={Boolean(hasSession)}
                    open={reporting}
                    onOpenChange={setReporting}
                    send={async (said) => {
                        const { operators } = await driveApi.reportOperators();
                        return page.report({ ...said, operators });
                    }}
                />
            )}
        </div>
    );
}

/* A link on the page followed with files still to send. */
function Leaving({ sender }: { sender: Sender }) {
    const blocker = useBlocker({
        shouldBlockFn: () => wouldLose(sender.getState()),
        withResolver: true,
        enableBeforeUnload: false,
    });
    return (
        <AlertDialog
            open={blocker.status === 'blocked'}
            onOpenChange={(open) => !open && blocker.reset?.()}
        >
            <AlertDialogContent>
                <AlertDialogHeader>
                    <AlertDialogTitle>Leave this page?</AlertDialogTitle>
                    <AlertDialogDescription>
                        Files that aren’t sent yet won’t be.
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel>Stay</AlertDialogCancel>
                    <AlertDialogAction variant="destructive" onClick={() => blocker.proceed?.()}>
                        Leave
                    </AlertDialogAction>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );
}

/* Keeps a phone's screen on while `on`: locked, it stops what a page is sending. */
function useScreenOn(on: boolean) {
    useEffect(() => {
        if (!on || !('wakeLock' in navigator)) return;
        let lock: WakeLockSentinel | null = null;
        let done = false;
        // Let go by the browser whenever the page is hidden: asked for again as it comes back.
        const askNow = async () => {
            if (document.visibilityState !== 'visible' || (lock && !lock.released)) return;
            // Refused on a low battery: the line above the files still says to keep the page open.
            const got = await navigator.wakeLock.request('screen').catch(() => null);
            if (done) void got?.release();
            else lock = got;
        };
        const ask = () => void askNow();
        ask();
        document.addEventListener('visibilitychange', ask);
        return () => {
            done = true;
            document.removeEventListener('visibilitychange', ask);
            void lock?.release();
        };
    }, [on]);
}
