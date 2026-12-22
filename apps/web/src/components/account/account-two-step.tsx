import type { KeyCreationOptions, TwoStepMethod, TwoStepStatus } from '@hushos/auth/api';
import { LostReply } from '@hushos/auth/client';
import type { SessionUser } from '@hushos/auth/protocol';
import { PASSWORD_MAX_LENGTH } from '@hushos/auth/protocol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DownloadIcon, EllipsisIcon } from 'lucide-react';
import {
    createContext,
    type ReactNode,
    useCallback,
    useContext,
    useEffect,
    useId,
    useRef,
    useState,
} from 'react';
import { devicesQueryOptions } from '@/components/account/account-devices';
import { CodeField as WordCodeField, useCodes } from '@/components/account/device-approvals';
import { deviceWords, RecentActivity } from '@/components/account/security-activity';
import { DialogField, Setting, SettingsGroup } from '@/components/account/settings';
import { CodeField } from '@/components/auth/code-field';
import { DeviceAsk } from '@/components/auth/device-ask';
import { Steps, useStepHere } from '@/components/auth/steps';
import { StepUpFields } from '@/components/auth/two-step-answer';
import { Way, WayList } from '@/components/auth/way-list';
import { QrCode } from '@/components/marks/qr-code';
import { CopyCheckIcon } from '@/components/shared/copy-button';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from '@/components/ui/dialog';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuGroup,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import { toast } from '@/components/ui/toast';
import { dayWords } from '@/lib/account/day-words';
import { whenPageLeaves } from '@/lib/account/new-phrase';
import { latestInHour } from '@/lib/account/rounded-hour';
import { whenBrowserLocks } from '@/lib/account/show-new-phrase';
import { authClient } from '@/lib/auth/auth-client';
import { preloadPasskeys } from '@/lib/auth/passkeys';
import { securityEventsQueryOptions, twoStepQueryOptions, useStepUp } from '@/lib/auth/two-step';
import { formatDay } from '@/lib/drive/drive';
import { copySecret } from '@/lib/platform/clipboard';
import { authError } from '@/lib/platform/form';
import { saveBlob } from '@/lib/platform/save-file';
import { cue } from '@/lib/platform/sounds';

/*
 * Two-step sign-in in Settings (docs/two-step-design.md 2, 3, 4, 7, 12): passkeys and security
 * keys (add, name, remove, up to ten), the authenticator app, approving on another device,
 * which of them is asked first, and the backup codes shown once. Every
 * change asks for the password again and, once the step is on, for the step; choosing what is
 * asked first changes only an order and asks for neither. Nothing shows on a server that has
 * two-step off.
 *
 * The section says its state once, beside its title. Off, it is one row with one button, which
 * opens on the ways to turn it on. On, a method is a row: its label, what it is and when it was
 * last used, and a menu of what can be done with it. One passkey is its kind's row; more are a row
 * each beneath it, since what is asked first, and adding another, belong to the kind. What
 * a change did is a toast; what went wrong stays in the section until the next try. The
 * cautions that were lines here are on /security.
 */

type Setup = 'key' | 'app' | 'device';
type What =
    /* Turning it on: the ways to, then the one chosen. */
    | { kind: 'turn-on'; way: Setup | null }
    | { kind: 'app'; mode: 'add' | 'replace' }
    | { kind: 'key' }
    | { kind: 'device' }
    | { kind: 'rename'; method: TwoStepMethod }
    /* `last`: the account's only method, as it was when asked for: removing it turns the step off. */
    | { kind: 'remove'; method: TwoStepMethod; last: boolean }
    | { kind: 'codes' };

const KEY_LIMIT = 10;
/* At this many backup codes or fewer, the count is shown as a warning: time to make new ones. */
const CODES_LOW = 2;
const kindWords = {
    webauthn: 'Passkey',
    totp: 'Authenticator app',
    device: 'Approve on another device',
} as const;
type Kind = keyof typeof kindWords;
type Approver = NonNullable<TwoStepStatus['approvers']>[number];
/* A device as the person knows it: its name, or what an unnamed one is called in the list. */
const approverName = (device: Approver) => device.name?.trim() || 'Unknown device';

export function AccountTwoStep({ user }: { user: SessionUser }) {
    const queryClient = useQueryClient();
    const status = useQuery(twoStepQueryOptions);
    /*
     * What the one dialog shows. It stays while the dialog fades out, so nothing is asked again on
     * the way, and goes with the dialog; `turn` makes each opening a new one, with nothing kept.
     */
    const [dialog, setDialog] = useState<{ what: What; turn: number } | null>(null);
    const [open, setOpen] = useState(false);
    const [problem, setProblem] = useState('');
    const [moving, setMoving] = useState(false);
    const refresh = () =>
        Promise.all([
            queryClient.invalidateQueries({ queryKey: twoStepQueryOptions.queryKey }),
            queryClient.invalidateQueries({ queryKey: securityEventsQueryOptions.queryKey }),
            queryClient.invalidateQueries({ queryKey: devicesQueryOptions.queryKey }),
        ]);
    // What a change did is said once, in a toast, and the section is read again either way.
    const finish = (said: string) => {
        if (said) toast.add({ type: 'success', title: said });
        void refresh();
    };
    /*
     * The control that opened a dialog can be gone by the time it closes (Turn on, once it is on;
     * the menu of a method that was removed): the cursor goes to the section's first one then.
     */
    const section = useRef<HTMLDivElement>(null);
    const begun = useRef(false);
    const firstButton = () => section.current?.querySelector('button') ?? true;
    const keepPlace = useCallback(() => {
        if (begun.current && document.activeElement === document.body)
            section.current?.querySelector('button')?.focus({ preventScroll: true });
    }, []);
    const begin = (what: What) => {
        begun.current = true;
        setProblem('');
        setDialog({ what, turn: (dialog?.turn ?? 0) + 1 });
        setOpen(true);
    };
    const close = () => setOpen(false);
    // A secret on screen goes at once, not with the dialog's fade.
    const forget = useCallback(() => {
        setOpen(false);
        setDialog(null);
    }, []);
    const methods = status.data?.methods ?? [];
    const app = methods.find((method) => method.kind === 'totp');
    const keys = methods.filter((method) => method.kind === 'webauthn');
    const device = methods.find((method) => method.kind === 'device');
    const on = status.data?.on === true;
    const rows = methods.map((method) => method.id).join();
    // Not under an open dialog: the cursor is the dialog's then, and `finalFocus` places it after.
    useEffect(() => {
        if (!open) keepPlace();
    }, [rows, on, open, keepPlace]);
    const what = dialog?.what;
    const openerGone =
        what?.kind === 'turn-on' ||
        (what?.kind === 'remove' && !methods.some(({ id }) => id === what.method.id));
    const defaultKind = status.data?.defaultKind ?? null;
    // Which kind is offered first changes only an order: no password, no step.
    async function makeDefault(kind: Kind) {
        setProblem('');
        setMoving(true);
        try {
            await authClient.setTwoStepDefault(kind);
            cue('success');
            finish(`${kind === 'device' ? 'Another device' : kindWords[kind]} is now asked first`);
        } catch (cause) {
            cue('error');
            setProblem(authError(cause));
            void refresh();
        } finally {
            setMoving(false);
        }
    }
    /*
     * "Asked first" beside the kind offered first, Ask first in the others' menus, and neither
     * with one kind: there is nothing to choose. It is a kind, not a key: the badge is on the
     * kind's row and never on one key among several. The server refuses a kind the account
     * doesn't have, so only those are offered.
     */
    const kinds = Number(Boolean(app)) + Number(keys.length > 0) + Number(Boolean(device));
    const choosing = on && kinds > 1;
    const askedFirst = (kind: Kind) =>
        choosing && defaultKind === kind ? <Badge>Asked first</Badge> : null;
    const askFirst = (kind: Kind) =>
        choosing && defaultKind !== kind ? (
            <DropdownMenuItem disabled={moving} onClick={() => void makeDefault(kind)}>
                Ask first
            </DropdownMenuItem>
        ) : null;
    // The last method is not removed: turning it off is turning the step off.
    const removeWords = methods.length === 1 ? 'Turn off' : 'Remove';
    const canAdd = authClient.canUsePasskeys();
    const addKey = canAdd && keys.length < KEY_LIMIT;
    const only = keys.length === 1 ? keys[0] : undefined;
    // Off, only what this server knows is offered: an older one has no approving from a device.
    const approving = status.data?.otherDevice !== undefined;
    const keyItems = (key: TwoStepMethod) => (
        <DropdownMenuItem onClick={() => begin({ kind: 'rename', method: key })}>
            Rename
        </DropdownMenuItem>
    );
    const removeItem = (method: TwoStepMethod) => (
        <DropdownMenuItem
            variant="destructive"
            onClick={() => begin({ kind: 'remove', method, last: methods.length === 1 })}
        >
            {method.kind === 'device' ? 'Turn off' : removeWords}
        </DropdownMenuItem>
    );
    const addAnother = addKey && (
        <DropdownMenuItem onClick={() => begin({ kind: 'key' })}>Add another</DropdownMenuItem>
    );
    return (
        <div ref={section} id="two-step" className="flex scroll-mt-20 flex-col gap-6">
            <SettingsGroup
                outlined
                title="Two-step sign-in"
                status={
                    status.isSuccess && (
                        <Badge
                            variant={on ? 'success' : 'outline'}
                            data-two-step={on ? 'on' : 'off'}
                        >
                            {on ? 'On' : 'Off'}
                        </Badge>
                    )
                }
            >
                {status.isPending ? (
                    <div className="flex flex-col gap-2 py-3" aria-busy="true">
                        <Skeleton className="h-5 w-48" />
                        <Skeleton className="h-4 w-72 max-w-full" />
                    </div>
                ) : status.isError ? (
                    <Setting
                        action={
                            <Button variant="outline" onClick={() => void status.refetch()}>
                                Try again
                            </Button>
                        }
                    >
                        <span role="alert" className="text-destructive">
                            Two-step sign-in couldn’t be loaded.
                        </span>
                    </Setting>
                ) : (
                    <>
                        {problem && (
                            <p role="alert" className="py-1 text-[13px] text-destructive">
                                {problem}
                            </p>
                        )}
                        {!on && (
                            <Setting
                                label="Second step"
                                action={
                                    <Button
                                        aria-label="Turn on two-step sign-in"
                                        onClick={() => begin({ kind: 'turn-on', way: null })}
                                    >
                                        Turn on
                                    </Button>
                                }
                            >
                                <span className="text-muted-foreground">None</span>
                            </Setting>
                        )}
                        {on && (
                            <Setting
                                label={keys.length > 1 ? 'Passkeys' : kindWords.webauthn}
                                data={{
                                    'data-two-step-keys': String(keys.length),
                                    ...(only && { 'data-two-step-key-row': '' }),
                                }}
                                action={
                                    keys.length > 0 ? (
                                        <>
                                            {askedFirst('webauthn')}
                                            {(only || addAnother || askFirst('webauthn')) && (
                                                <RowMenu
                                                    name={only ? keyName(only) : 'passkeys'}
                                                    added={only?.lastUsedAt ? only : undefined}
                                                >
                                                    {only && keyItems(only)}
                                                    {askFirst('webauthn')}
                                                    {addAnother}
                                                    {only && removeItem(only)}
                                                </RowMenu>
                                            )}
                                        </>
                                    ) : (
                                        addKey && (
                                            <Button
                                                variant="outline"
                                                aria-label="Add passkey or security key"
                                                onClick={() => begin({ kind: 'key' })}
                                            >
                                                Add
                                            </Button>
                                        )
                                    )
                                }
                                below={
                                    keys.length > 0 &&
                                    !canAdd && (
                                        <p className="text-[13px] text-muted-foreground">
                                            {CANT_USE_KEYS}
                                        </p>
                                    )
                                }
                            >
                                {only ? (
                                    <KeyFacts method={only} />
                                ) : (
                                    <span className="text-muted-foreground">
                                        {keys.length > 0
                                            ? keysCount(keys.length)
                                            : canAdd
                                              ? 'None'
                                              : CANT_USE_KEYS}
                                    </span>
                                )}
                            </Setting>
                        )}
                        {keys.length > 1 && (
                            <ul
                                aria-label="Passkeys and security keys"
                                className="m-0 list-none p-0"
                            >
                                {keys.map((key) => (
                                    <li key={key.id} data-two-step-key-row>
                                        <Setting
                                            action={
                                                <RowMenu
                                                    name={keyName(key)}
                                                    added={key.lastUsedAt ? key : undefined}
                                                >
                                                    {keyItems(key)}
                                                    {removeItem(key)}
                                                </RowMenu>
                                            }
                                        >
                                            <KeyFacts method={key} />
                                        </Setting>
                                    </li>
                                ))}
                            </ul>
                        )}
                        {on && (
                            <Setting
                                label={kindWords.totp}
                                data={{ 'data-two-step-app': app ? 'on' : 'off' }}
                                action={
                                    app ? (
                                        <>
                                            {askedFirst('totp')}
                                            <RowMenu
                                                name="authenticator app"
                                                added={app.lastUsedAt ? app : undefined}
                                            >
                                                {askFirst('totp')}
                                                <DropdownMenuItem
                                                    onClick={() =>
                                                        begin({ kind: 'app', mode: 'replace' })
                                                    }
                                                >
                                                    Replace
                                                </DropdownMenuItem>
                                                {removeItem(app)}
                                            </RowMenu>
                                        </>
                                    ) : (
                                        <Button
                                            variant="outline"
                                            aria-label="Add authenticator app"
                                            onClick={() => begin({ kind: 'app', mode: 'add' })}
                                        >
                                            Add
                                        </Button>
                                    )
                                }
                                below={
                                    status.data.totpFrozen && (
                                        <p className="text-[13px] text-muted-foreground">
                                            A backup code or your recovery phrase lifts the pause.
                                        </p>
                                    )
                                }
                            >
                                <span className="flex min-w-0 flex-wrap items-center gap-2 text-muted-foreground">
                                    {app ? sentence(when(app)) : 'None'}
                                    {app && status.data.totpFrozen && (
                                        <Badge variant="warning">Paused</Badge>
                                    )}
                                </span>
                            </Setting>
                        )}
                        {/* Only where the server knows the method: a row for it, On or Off. */}
                        {on && (device || approving) && (
                            <Setting
                                label={kindWords.device}
                                data={{ 'data-two-step-device': device ? 'on' : 'off' }}
                                action={
                                    device ? (
                                        <>
                                            {askedFirst('device')}
                                            <RowMenu name="Approve on another device">
                                                {askFirst('device')}
                                                {removeItem(device)}
                                            </RowMenu>
                                        </>
                                    ) : (
                                        status.data.otherDevice && (
                                            <Button
                                                variant="outline"
                                                aria-label="Turn on Approve on another device"
                                                onClick={() => begin({ kind: 'device' })}
                                            >
                                                Turn on
                                            </Button>
                                        )
                                    )
                                }
                            >
                                <span className="text-muted-foreground">
                                    {device
                                        ? 'On'
                                        : status.data.otherDevice
                                          ? 'Off'
                                          : NEEDS_ANOTHER}
                                </span>
                            </Setting>
                        )}
                        {on && (
                            <Setting
                                label="Backup codes"
                                action={
                                    <RowMenu name="backup codes">
                                        <DropdownMenuItem onClick={() => begin({ kind: 'codes' })}>
                                            New codes
                                        </DropdownMenuItem>
                                    </RowMenu>
                                }
                            >
                                {/* Two or fewer: the same words, in the warning tone, and no sentence. */}
                                {status.data.backupCodesLeft <= CODES_LOW ? (
                                    <Badge variant="warning" data-codes-low>
                                        {codesLeft(status.data)}
                                    </Badge>
                                ) : (
                                    <span className="text-muted-foreground">
                                        {codesLeft(status.data)}
                                    </span>
                                )}
                            </Setting>
                        )}
                    </>
                )}
            </SettingsGroup>
            {status.isSuccess && <RecentActivity />}
            <Frame
                open={open}
                onClose={close}
                onGone={() => setDialog(null)}
                finalFocus={() => (openerGone ? firstButton() : true)}
            >
                {dialog && (
                    // Two steps deep: the ways to turn it on, then the way chosen, with its own.
                    <Steps
                        key={dialog.turn}
                        step={dialog.what.kind === 'turn-on' ? (dialog.what.way ?? 'ways') : 'only'}
                        at={dialog.what.kind === 'turn-on' && dialog.what.way ? 1 : 0}
                    >
                        {content(dialog.what)}
                    </Steps>
                )}
            </Frame>
        </div>
    );

    function content(what: What) {
        const chosen = what.kind === 'turn-on' ? what.way : what.kind;
        const common = { user, onClose: close, onForget: forget, onDone: finish };
        const setup = {
            ...common,
            first: what.kind === 'turn-on',
            onBack: () =>
                setDialog((now) => now && { ...now, what: { kind: 'turn-on', way: null } }),
        };
        if (chosen === null)
            return (
                <ChooseWay
                    passkeys={canAdd}
                    device={approving ? status.data?.otherDevice === true : null}
                    onChoose={(way) =>
                        setDialog((now) => now && { ...now, what: { kind: 'turn-on', way } })
                    }
                />
            );
        if (chosen === 'key') return <KeyDialog {...setup} />;
        if (chosen === 'device')
            return <DeviceDialog {...setup} approvers={status.data?.approvers ?? []} />;
        if (chosen === 'app')
            return <AppDialog {...setup} mode={what.kind === 'app' ? what.mode : 'on'} />;
        if (what.kind === 'rename')
            return <RenameKeyDialog method={what.method} onClose={close} onDone={finish} />;
        if (what.kind === 'remove')
            return (
                <RemoveDialog
                    method={what.method}
                    last={what.last}
                    onClose={close}
                    onDone={finish}
                />
            );
        return <NewCodesDialog {...common} />;
    }
}

const CANT_USE_KEYS = 'This browser can’t use passkeys or security keys.';
const NEEDS_ANOTHER = 'Needs another device';

/* What can be done with a row, behind one quiet button at its end. */
function RowMenu({
    name,
    added,
    children,
}: {
    name: string;
    /* Said at the menu's head where the row says when the method was used instead. */
    added?: TwoStepMethod;
    children: ReactNode;
}) {
    return (
        // A bare ⋯ hangs its padding, so the dots end on the buttons' edge.
        <span className="-mr-2">
            <DropdownMenu>
                <DropdownMenuTrigger
                    render={
                        <Button
                            variant="ghost"
                            size="icon"
                            aria-label={`More for ${name}`}
                            className="text-muted-foreground hover:text-foreground"
                        />
                    }
                >
                    <EllipsisIcon className="size-5" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-44">
                    <DropdownMenuGroup>
                        {added && (
                            <DropdownMenuLabel>Added {dayWords(added.createdAt)}</DropdownMenuLabel>
                        )}
                        {children}
                    </DropdownMenuGroup>
                </DropdownMenuContent>
            </DropdownMenu>
        </span>
    );
}

/* The server rounds these down to the hour; when a method was added is exact. */
const roundedDay = (iso: string) => formatDay(latestInHour(iso));

/*
 * A method's one fact: when it was last used, or when it was added if it never was. The server
 * rounds the first down to the hour; the second is exact.
 */
const when = (method: TwoStepMethod) =>
    method.lastUsedAt
        ? `used ${dayWords(latestInHour(method.lastUsedAt))}`
        : `added ${dayWords(method.createdAt)}`;
const sentence = (words: string) => words[0]!.toUpperCase() + words.slice(1);

/* How many keys, or that these are all an account can have, which is also why Add is gone. */
const keysCount = (count: number) =>
    count >= KEY_LIMIT ? `${count}, the most an account can have` : String(count);

const keyName = (key: TwoStepMethod) => key.name ?? 'Security key';

/* One key: its name, when it was used, and where it lives when that is more than one device. */
function KeyFacts({ method }: { method: TwoStepMethod }) {
    return (
        <span className="flex min-w-0 flex-col gap-0.5">
            <span className="wrap-anywhere text-muted-foreground">
                <span className="text-foreground">{keyName(method)}</span>, {when(method)}
            </span>
            {method.synced && (
                <span className="text-[13px] text-muted-foreground">
                    Saved in a password manager
                </span>
            )}
        </span>
    );
}

function codesLeft(status: TwoStepStatus) {
    const left = status.backupCodesLeft;
    return left === 0 ? 'None left' : `${left} left`;
}

/* ------------------------------------------------------------------------- */
/* Dialogs                                                                    */
/* ------------------------------------------------------------------------- */

/*
 * The one dialog of the section. What it shows changes in place, a step at a time, and tells it
 * whether it may be closed: not while a request runs, nor over something shown once.
 */
type Held = { pending: boolean; locked: boolean; described: boolean };
const free: Held = { pending: false, locked: false, described: false };
const FrameContext = createContext<{ id: string; hold: (held: Held) => void }>({
    id: '',
    hold: () => {},
});

function Frame({
    open,
    onClose,
    onGone,
    finalFocus,
    children,
}: {
    open: boolean;
    onClose: () => void;
    /* Faded out: what it showed can go. */
    onGone: () => void;
    /* Where the cursor goes as it closes; true for the control that opened it. */
    finalFocus: () => HTMLElement | true;
    children: ReactNode;
}) {
    const id = useId();
    const [held, hold] = useState(free);
    return (
        <Dialog
            open={open}
            onOpenChange={(next) => !next && !held.pending && !held.locked && onClose()}
            onOpenChangeComplete={(now) => {
                if (now) return;
                hold(free);
                onGone();
            }}
        >
            <DialogContent
                className="sm:max-w-[440px]"
                finalFocus={finalFocus}
                showCloseButton={!held.locked}
                // Its title changes with its step, and the step before is still leaving.
                aria-labelledby={`${id}-title`}
                aria-describedby={held.described ? `${id}-about` : undefined}
            >
                <FrameContext value={{ id, hold }}>{children}</FrameContext>
            </DialogContent>
        </Dialog>
    );
}

function Shell({
    step,
    at,
    locked = false,
    pending,
    title,
    description,
    children,
    footer,
    onSubmit,
}: {
    /* Which of the dialog's steps this is, and how far along. */
    step: string;
    at: number;
    /* Showing something that is shown once: only its own button closes it. */
    locked?: boolean;
    pending: boolean;
    title: string;
    description?: ReactNode;
    children?: ReactNode;
    footer?: ReactNode;
    onSubmit: () => void;
}) {
    const { hold } = useContext(FrameContext);
    const described = Boolean(description);
    useEffect(() => hold({ pending, locked, described }), [hold, pending, locked, described]);
    return (
        <Steps step={step} at={at}>
            <form
                noValidate
                aria-busy={pending}
                className="flex flex-col gap-5"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (!pending) onSubmit();
                }}
            >
                <Titles title={title} description={description} />
                {children}
                {footer && <DialogFooter>{footer}</DialogFooter>}
            </form>
        </Steps>
    );
}

function Titles({ title, description }: { title: string; description?: ReactNode }) {
    const { id } = useContext(FrameContext);
    // On its way out it no longer names the dialog.
    const here = useStepHere();
    return (
        <DialogHeader>
            <DialogTitle
                id={here ? `${id}-title` : `${id}-title-before`}
                data-step-title
                tabIndex={-1}
                className="outline-none"
            >
                {title}
            </DialogTitle>
            {description && (
                <DialogDescription id={here ? `${id}-about` : `${id}-about-before`}>
                    {description}
                </DialogDescription>
            )}
        </DialogHeader>
    );
}

/*
 * The ways to turn it on, in plain words, with the easiest marked. One that can't be used from
 * here stays, and says why.
 */
function ChooseWay({
    passkeys,
    device,
    onChoose,
}: {
    passkeys: boolean;
    /* Whether another device could approve; null where the server doesn't know the method. */
    device: boolean | null;
    onChoose: (way: Setup) => void;
}) {
    // Read ahead, so the next step says at once how many devices it would sign out.
    useQuery(devicesQueryOptions);
    return (
        <Shell
            step="ways"
            at={0}
            pending={false}
            title="Turn on two-step sign-in"
            description="After your password, HushOS asks for one more thing only you have."
            onSubmit={() => {}}
        >
            <WayList label="Ways to confirm it’s you">
                <Way
                    method="webauthn"
                    need={passkeys ? 'Your fingerprint, face or a security key' : CANT_USE_KEYS}
                    badge={passkeys && <Badge>Easiest</Badge>}
                    disabled={!passkeys}
                    onChoose={() => onChoose('key')}
                />
                <Way
                    method="totp"
                    need="A six-digit code from your phone"
                    onChoose={() => onChoose('app')}
                />
                {device !== null && (
                    <Way
                        method="device"
                        name={kindWords.device}
                        need={device ? 'A phone or browser you’re signed in on' : NEEDS_ANOTHER}
                        disabled={!device}
                        onChoose={() => onChoose('device')}
                    />
                )}
            </WayList>
        </Shell>
    );
}

/* What every step of setting a method up is given. */
type SetupProps = {
    user: SessionUser;
    /* The account has no method yet: this one turns the step on. */
    first: boolean;
    /* Back to the ways to turn it on. */
    onBack: () => void;
    onClose: () => void;
    /* Takes the dialog and what it shows off the screen at once. */
    onForget: () => void;
    onDone: (said: string) => void;
};

/* The quiet button beside a step's own: a step back while turning on, or out. */
function Leave({
    onBack,
    onClose,
    pending,
}: {
    onBack?: () => void;
    onClose: () => void;
    pending: boolean;
}) {
    return (
        <Button type="button" variant="outline" disabled={pending} onClick={onBack ?? onClose}>
            {onBack ? 'Back' : 'Cancel'}
        </Button>
    );
}

const Problem = ({ children }: { children: ReactNode }) =>
    children ? (
        <p role="alert" className="text-[13px] text-destructive">
            {children}
        </p>
    ) : null;

function PasswordField({
    value,
    onChange,
    disabled,
    tried,
}: {
    value: string;
    onChange: (value: string) => void;
    disabled: boolean;
    tried: boolean;
}) {
    return (
        <DialogField
            label="Password"
            type="password"
            autoComplete="current-password"
            maxLength={PASSWORD_MAX_LENGTH}
            value={value}
            disabled={disabled}
            onChange={(event) => onChange(event.target.value)}
            error={tried && !value ? 'Enter your password.' : undefined}
        />
    );
}

/*
 * A secret copied the way the others are (lib/platform/clipboard.ts): cleared from the clipboard two
 * minutes later, and said so. Returns whether it was copied.
 */
async function copyAsSecret(value: string, what: string) {
    try {
        await copySecret(value);
        cue('success', { volume: 0.4 });
        toast.add({
            type: 'success',
            title: `${what} copied`,
            description: 'Cleared from the clipboard in two minutes.',
        });
        return true;
    } catch {
        cue('error');
        toast.add({
            type: 'error',
            title: 'Copy failed',
            description:
                'Your browser blocked clipboard access. Select the text and copy it instead.',
        });
        return false;
    }
}

/*
 * The ten codes, shown once: to keep as a file made on this device, or to copy. A step of the
 * dialog that made them, so its `Shell` is that dialog's own. Download is the blue button until
 * they are kept, then Done is; Done always works, and nothing else closes this.
 */
const codesStep = (at: number, kept: boolean) => ({
    step: 'codes',
    at,
    locked: true,
    pending: false,
    footer: (
        <Button type="submit" variant={kept ? 'default' : 'outline'}>
            Done
        </Button>
    ),
});

function BackupCodes({
    codes,
    email,
    kept,
    onKept,
}: {
    codes: string[];
    email: string;
    kept: boolean;
    onKept: () => void;
}) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 1_600);
        return () => window.clearTimeout(timer);
    }, [copied]);
    async function copy() {
        const done = await copyAsSecret(codes.join('\n'), 'Backup codes');
        setCopied(done);
        if (done) onKept();
    }
    function download() {
        const made = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long' }).format(new Date());
        const text = [
            'HushOS backup codes',
            `Account: ${email}`,
            `Made: ${made}`,
            '',
            'Each code works once, in place of a code from your authenticator app.',
            '',
            ...codes,
            '',
        ].join('\n');
        saveBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), 'hushos-backup-codes.txt');
        cue('success', { volume: 0.4 });
        onKept();
    }
    return (
        <>
            <ul
                aria-label="Backup codes"
                className="m-0 grid list-none grid-cols-2 gap-1.5 p-0 font-mono text-sm"
            >
                {codes.map((code) => (
                    <li
                        key={code}
                        className="rounded-sm bg-muted px-2.5 py-2 hc:border hc:border-edge"
                    >
                        {code}
                    </li>
                ))}
            </ul>
            <div className="flex flex-wrap gap-2">
                <Button type="button" variant={kept ? 'outline' : 'default'} onClick={download}>
                    <DownloadIcon aria-hidden="true" />
                    Download
                </Button>
                <Button type="button" variant="outline" onClick={() => void copy()}>
                    <CopyCheckIcon done={copied} />
                    {copied ? 'Copied' : 'Copy'}
                </Button>
            </div>
        </>
    );
}

const devicesGone = (count: number) =>
    `${count} other ${count === 1 ? 'device' : 'devices'} removed`;

/*
 * The end of turning it on: the backup codes, and the other devices removed behind them. The
 * codes come first, since they are shown once and nothing that follows may cost them; the removal
 * never holds them or the dialog. What it did is the server's to say, whatever the list showed:
 * how many, beside the codes, or in a notice once the dialog has closed. So is a failure.
 */
function useTurnedOn({ user, onClose, onDone }: Pick<SetupProps, 'user' | 'onClose' | 'onDone'>) {
    const [codes, setCodes] = useState<string[] | null>(null);
    const [removal, setRemoval] = useState<'no' | 'running' | 'failed' | number>('no');
    const [kept, setKept] = useState(false);
    const closed = useRef(false);
    return {
        show(backupCodes: string[]) {
            setCodes(backupCodes);
            onDone('');
        },
        /* `keep`: the device that approves, which is the method. */
        signOutOthers(password: string, keep?: string) {
            setRemoval('running');
            void (
                keep === undefined
                    ? authClient.removeOtherDevices(password)
                    : authClient.removeOtherDevices(password, keep)
            ).then(
                (answer) => {
                    // A reply that is not the server's own claims no number.
                    const removed = Number.isInteger(answer?.removed) ? answer.removed : 0;
                    setRemoval(removed);
                    onDone(closed.current && removed > 0 ? devicesGone(removed) : '');
                },
                () => {
                    setRemoval('failed');
                    toast.add({
                        type: 'error',
                        title: 'Your other devices weren’t removed',
                        description: 'You can remove them under Devices.',
                    });
                },
            );
        },
        /* The codes' own screen, once there are codes. */
        screen: codes && (
            <Shell
                {...codesStep(2, kept)}
                title="Save your backup codes"
                description="Use one if you can’t confirm another way. Each works once, and they aren’t shown again."
                // Never held by the removal: a request that hangs must not keep the person here.
                onSubmit={() => {
                    closed.current = true;
                    onDone('Two-step sign-in is on');
                    onClose();
                }}
            >
                <BackupCodes
                    codes={codes}
                    email={user.email}
                    kept={kept}
                    onKept={() => setKept(true)}
                />
                {removal === 'failed' ? (
                    <Problem>
                        Your other devices weren’t removed. You can remove them under Devices.
                    </Problem>
                ) : (
                    removal !== 'no' &&
                    removal !== 0 && (
                        <output className="text-[13px] text-muted-foreground">
                            {removal === 'running'
                                ? 'Removing your other devices'
                                : devicesGone(removal)}
                        </output>
                    )
                )}
            </Shell>
        ),
    };
}

/* Copies the app's key: a secret, so by `copyAsSecret`. Looks as CopyButton does. */
function CopyKey({ value }: { value: string }) {
    const [copied, setCopied] = useState(false);
    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 1_600);
        return () => window.clearTimeout(timer);
    }, [copied]);
    return (
        <button
            type="button"
            onClick={() => void copyAsSecret(value, 'Key').then(setCopied)}
            aria-label={copied ? 'Copied' : 'Copy key'}
            title="Copy key"
            className={`grid size-8 shrink-0 cursor-pointer place-items-center rounded-md border border-input bg-card text-muted-foreground transition-colors hover:bg-hover hover:text-foreground ${copied ? 'text-success' : ''}`}
        >
            <CopyCheckIcon done={copied} className="size-3.5" />
        </button>
    );
}

/* The app's key in groups of four, as authenticator apps show it for typing. */
const grouped = (secret: string) => secret.match(/.{1,4}/g)?.join(' ') ?? secret;

/*
 * Turning the step on, or replacing the app: the password (and the step, once it is on), the
 * QR code with the key to type beneath it, a code from the app to confirm, and, the first
 * time, the backup codes.
 */
/*
 * While a dialog is open with a secret on it (an authenticator key, backup codes): a lock or a
 * sign-out anywhere, here or in another tab, or the page being left, closes it and forgets
 * them. Account stays mounted when the browser locks, so nothing else would. The returned
 * count moves each time: an answer that comes back after it moved is dropped, so a late
 * reply cannot put the secret back on screen.
 */
function useForgottenOnLock(forget: () => void) {
    const era = useRef(0);
    const latest = useRef(forget);
    useEffect(() => {
        latest.current = forget;
    });
    useEffect(() => {
        const gone = () => {
            era.current += 1;
            latest.current();
        };
        const locked = whenBrowserLocks(gone);
        const leaving = whenPageLeaves(gone);
        return () => {
            locked();
            leaving();
        };
    }, []);
    return era;
}

function AppDialog({
    user,
    mode,
    onBack,
    onClose,
    onForget,
    onDone,
}: Omit<SetupProps, 'first'> & {
    /* `on`: the account's first method. `add`: an app beside its keys. `replace`: a new app for the old. */
    // The new title is read out from there; the press was elsewhere.
    const toTitle = () => document.getElementById(`${frameId}-title`)?.focus();
    /* True when the account turns out to have an app this dialog did not know of. */
    async function appThere() {
        if (replacing) return false;
        const now = await queryClient.fetchQuery({ ...twoStepQueryOptions, staleTime: 0 });
        if (!now.methods.some(({ kind }) => kind === 'totp')) return false;
        setReplacing(true);
        return true;
    }
    mode: 'on' | 'add' | 'replace';
}) {
    const codeId = useId();
    const step = useStepUp('two-step');
    const [password, setPassword] = useState('');
    const [tried, setTried] = useState(false);
    const [pending, setPending] = useState(false);
            // Before anything is sent: a replacement is agreed to as one.
            if (step.challenge && (await appThere())) return toTitle();
    const [error, setError] = useState('');
    const [app, setApp] = useState<{ id: string; secret: string; uri: string } | null>(null);
    const [code, setCode] = useState('');
    const [signOutOthers, setSignOutOthers] = useState(true);
    const on = useTurnedOn({ user, onClose, onDone });
    // An account has one app, so with one there this replaces it. Another tab can add it while
    // this is open: the dialog then says so, and waits for another press (`appThere`).
    const [replacing, setReplacing] = useState(mode === 'replace');
    const queryClient = useQueryClient();
            // The step went on elsewhere, perhaps with an app: said with the step's fields. If it
            // can't be read now, the next press looks again.
            const there =
                (cause as { code?: unknown } | null)?.code === 'two-step' &&
                (await appThere().catch(() => false));
    const { id: frameId } = useContext(FrameContext);
            if (there) toTitle();
    // Another tab can turn the step on while this is open: it then asks for the step, and this
    // app is added beside the method there.
    const turningOn = mode === 'on' && !step.challenge;
    const era = useForgottenOnLock(onForget);
    // With the step already on it is needed from the start: its fields are there when the dialog opens.
    const { ask } = step;
    useEffect(() => {
        if (mode !== 'on') void ask().catch(() => {});
        // Only when the dialog opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode]);

    async function start() {
        setTried(true);
        if (!password) return;
        setPending(true);
        setError('');
        try {
            if (await step.ask()) return;
            const twoStep = await step.prove();
            if (twoStep === null) return;
            const at = era.current;
            const started = await authClient.startAuthenticator(password, twoStep);
            if (at !== era.current) return;
            setApp(started);
            setTried(false);
        } catch (cause) {
            cue('error');
            if (!(await step.failed(cause))) setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    async function confirm() {
        if (!app) return;
        setTried(true);
        if (code.length !== 6) {
            document.getElementById(codeId)?.focus();
            return;
        }
        setPending(true);
        setError('');
        try {
            const at = era.current;
            const confirmed = await authClient.confirmAuthenticator(app.id, code);
            if (at !== era.current) return;
            const backupCodes = 'backupCodes' in confirmed ? confirmed.backupCodes : null;
            cue('success');
            if (!backupCodes) {
                // Turning the step on always comes back with the codes. An answer without
                // them is not the server's answer to that: nothing is claimed, and the
                // section behind this dialog is read again (below).
                if (turningOn)
                    throw new LostReply(
                        'The server’s answer didn’t arrive, so HushOS can’t tell whether two-step sign-in was turned on. Check before you try again.',
                    );
                onDone(replacing ? 'Authenticator app replaced' : 'Authenticator app added');
                onClose();
                return;
            }
            on.show(backupCodes);
            // Then the other devices, which signed in before the step was on: removed whenever
            // the box is ticked, whatever the list said (the server removes none when there
            // are none), and also when it showed none and so no box.
            // Only when the step is being turned on. Replacing or adding an app never removes
            // a device, even when it comes back with codes: another tab removed the last
            // method meanwhile, and nobody was offered, or agreed to, any removal here.
            if (turningOn && signOutOthers) on.signOutOthers(password);
        } catch (cause) {
            cue('error');
            // The setup ran out (ten minutes): back to the start, with why.
            const { status, code: why } = (cause ?? {}) as { status?: unknown; code?: unknown };
            if (status === 404) setApp(null);
            // Then, or when the code was wrong, the cells are empty for the next one. A code
            // that never got there stays, to be sent again.
            if (status === 404 || why === 'step-wrong') {
                setCode('');
                setTried(false);
                document.getElementById(codeId)?.focus();
            }
            // Any failure may hide a change that went through (a reply that was not the
            // server's own, a dropped connection, a gateway's 502): the section behind this
            // dialog is read again, and shows whether the step is on. Reading it costs nothing.
            onDone('');
            setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    if (on.screen) return on.screen;
    if (app) {
        const invalid = tried && code.length !== 6;
        return (
            <Shell
                step="app"
                at={1}
                pending={pending}
                title={replacing ? 'Add your new authenticator app' : 'Add your authenticator app'}
                description="Scan this with the app, then enter the code it shows."
                onSubmit={() => void confirm()}
                footer={
                    <>
                        <Leave
                            onBack={
                                mode === 'on'
                                    ? () => {
                                          setApp(null);
                                          setCode('');
                                          setError('');
                                          setTried(false);
                                      }
                                    : undefined
                            }
                            onClose={onClose}
                            pending={pending}
                        />
                        <Button type="submit" disabled={pending}>
                            {pending
                                ? 'Checking'
                                : replacing
                                  ? 'Replace app'
                                  : turningOn
                                    ? 'Turn on'
                                    : 'Add app'}
                        </Button>
                    </>
                }
            >
                <div className="flex flex-col items-center gap-3">
                    <div className="rounded-md border border-rule bg-white p-2">
                        <QrCode
                            value={app.uri}
                            kind="recovery"
                            size={184}
                            title="A code for your authenticator app"
                        />
                    </div>
                    <div className="flex w-full flex-col items-center gap-1.5">
                        <span className="text-[13px] text-muted-foreground">
                            Or type this key into the app
                        </span>
                        <span className="flex max-w-full items-center gap-2">
                            <span
                                data-two-step-key
                                className="max-w-[22ch] font-mono text-sm tracking-[0.04em] wrap-anywhere"
                            >
                                {grouped(app.secret)}
                            </span>
                            <CopyKey value={app.secret} />
                        </span>
                    </div>
                </div>
                <CodeField
                    id={codeId}
                    label="Code from your authenticator app"
                    labelled
                    // The cursor goes to the title: there is a code to scan before one to type.
                    autoFocus={false}
                    value={code}
                    busy={pending}
                    error={invalid ? 'Enter the 6-digit code the app shows.' : error}
                    onChange={(next) => {
                        setCode(next);
                        setError('');
                    }}
                />
            </Shell>
        );
    }
    return (
        <Shell
            step="password"
            at={0}
            pending={pending}
            title={replacing ? 'Replace your authenticator app?' : 'Add an authenticator app'}
            onSubmit={() => void start()}
            footer={
                <>
                    <Leave
                        onBack={mode === 'on' ? onBack : undefined}
                        onClose={onClose}
                        pending={pending}
                    />
                    <Button type="submit" disabled={pending}>
                        {pending ? 'Checking' : 'Continue'}
                    </Button>
                </>
            }
        >
            <PasswordField
                value={password}
                onChange={setPassword}
                disabled={pending}
                tried={tried}
            />
            <StepUpFields step={step} disabled={pending} />
            {turningOn && (
                <SignOutOthers
                    checked={signOutOthers}
                    onChange={setSignOutOthers}
                    disabled={pending}
                />
            )}
            <Problem>{error}</Problem>
        </Shell>
    );
}

/*
 * The offer made whenever the step is being turned on: the other devices never passed it. The list
 * only words it: how many, no number when it could not be read, and no box when it was read and
 * shows none. What is removed is the server's to say (`useTurnedOn`): a device may have signed in
 * since the list was read.
 */
function SignOutOthers({
    checked,
    onChange,
    disabled,
    keeps,
}: {
    checked: boolean;
    onChange: (checked: boolean) => void;
    disabled: boolean;
    /* The device that approves, which stays signed in: it is the method. Empty until one is chosen. */
    keeps?: string;
}) {
    const id = useId();
    const devices = useQuery(devicesQueryOptions);
    // Every device that could approve is one of the others, so whichever is chosen there is one fewer.
    const listed = devices.isSuccess
        ? devices.data.devices.filter((device) => !device.current && device.id !== keeps).length
        : null;
    const others = listed !== null && keeps === '' ? Math.max(listed - 1, 0) : listed;
    if (others === 0) return null;
    return (
        <div className="flex items-start gap-3">
            <Checkbox
                id={id}
                checked={checked}
                disabled={disabled}
                onCheckedChange={(next) => onChange(next === true)}
                aria-describedby={`${id}-about`}
                className="mt-0.5"
            />
            <span className="flex flex-col gap-0.5 text-sm">
                <label htmlFor={id} className="font-semibold">
                    Remove my {others !== null && others > 1 ? `${others} ` : ''}other{' '}
                    {others === 1 ? 'device' : 'devices'}
                </label>
                <span id={`${id}-about`} className="text-[13px] text-muted-foreground">
                    {others === 1 ? 'It signs in' : 'They sign in'} once more, with the new step.
                    {keeps !== undefined && ' The one that approves stays signed in.'}
                </span>
            </span>
        </div>
    );
}

/*
 * Adding a passkey or security key: the password (and the step, once it is on), then the key
 * itself, asked by the browser on the press of Add, with a name for it if the person wants
 * one. The account's first method turns the step on, and its backup codes follow.
 */
function KeyDialog({ user, first, onBack, onClose, onForget, onDone }: SetupProps) {
    const step = useStepUp('two-step');
    const [password, setPassword] = useState('');
    const [tried, setTried] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [started, setStarted] = useState<{
        registrationToken: string;
        options: KeyCreationOptions;
    } | null>(null);
    const [name, setName] = useState('');
    const [signOutOthers, setSignOutOthers] = useState(true);
    const on = useTurnedOn({ user, onClose, onDone });
    // Another tab can turn the step on while this is open: it then asks for the step, and what
    // this adds is one more method.
    const turningOn = first && !step.challenge;
    const era = useForgottenOnLock(onForget);
    const { ask } = step;
    useEffect(() => {
        // The browser's part is fetched now, so the press that adds the key goes straight to it.
        preloadPasskeys();
        if (!first) void ask().catch(() => {});
        // Only when the dialog opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [first]);

    async function start() {
        setTried(true);
        if (!password) return;
        setPending(true);
        setError('');
        try {
            if (await step.ask()) return;
            const twoStep = await step.prove();
            if (twoStep === null) return;
            const at = era.current;
            const next = await authClient.startPasskey(password, twoStep);
            if (at !== era.current) return;
            setStarted(next);
            setTried(false);
        } catch (cause) {
            cue('error');
            if (!(await step.failed(cause))) setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    async function add() {
        if (!started) return;
        const label = name.trim();
        if (Array.from(label).length > 40) return setError('Use no more than 40 characters.');
        setPending(true);
        setError('');
        try {
            const at = era.current;
            // The browser's sheet opens here, on this press.
            const added = await authClient.addPasskey(started, label || undefined);
            if (at !== era.current) return;
            cue('success');
            if (!added.backupCodes) {
                // Turning the step on always comes back with the codes: without them they were
                // missed, and the section behind is read again.
                if (turningOn)
                    throw new LostReply(
                        'The server’s answer didn’t arrive, so HushOS can’t tell whether two-step sign-in was turned on. Check before you try again.',
                    );
                onDone('Passkey or security key added');
                onClose();
                return;
            }
            on.show(added.backupCodes);
            if (turningOn && signOutOthers) on.signOutOthers(password);
        } catch (cause) {
            cue('error');
            // Nothing was sent when the browser's sheet was closed: the same setup still stands.
            // Anything the server answered ends it (a registration is good for one answer),
            // and may hide a key that was added: the section behind is read again.
            if ((cause as { kept?: unknown } | null)?.kept !== true) {
                setStarted(null);
                setTried(false);
                onDone('');
            }
            setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    if (on.screen) return on.screen;
    if (started)
        return (
            <Shell
                step="key"
                at={1}
                pending={pending}
                title="Add your passkey"
                description="Your browser asks for your fingerprint, face or security key next."
                onSubmit={() => void add()}
                footer={
                    <>
                        <Leave
                            onBack={
                                first
                                    ? () => {
                                          setStarted(null);
                                          setError('');
                                          setTried(false);
                                      }
                                    : undefined
                            }
                            onClose={onClose}
                            pending={pending}
                        />
                        <Button type="submit" disabled={pending}>
                            {pending
                                ? 'Waiting for your key'
                                : turningOn
                                  ? 'Add and turn on'
                                  : 'Add'}
                        </Button>
                    </>
                }
            >
                <DialogField
                    label="Name"
                    value={name}
                    maxLength={40}
                    autoComplete="off"
                    placeholder="Security key"
                    disabled={pending}
                    onChange={(event) => {
                        setName(event.target.value);
                        setError('');
                    }}
                    hint="Optional."
                />
                <Problem>{error}</Problem>
            </Shell>
        );
    return (
        <Shell
            step="password"
            at={0}
            pending={pending}
            title="Add a passkey"
            onSubmit={() => void start()}
            footer={
                <>
                    <Leave
                        onBack={first ? onBack : undefined}
                        onClose={onClose}
                        pending={pending}
                    />
                    <Button type="submit" disabled={pending}>
                        {pending ? 'Checking' : 'Continue'}
                    </Button>
                </>
            }
        >
            <PasswordField
                value={password}
                onChange={setPassword}
                disabled={pending}
                tried={tried}
            />
            <StepUpFields step={step} disabled={pending} />
            {turningOn && (
                <SignOutOthers
                    checked={signOutOthers}
                    onChange={setSignOutOthers}
                    disabled={pending}
                />
            )}
            <Problem>{error}</Problem>
        </Shell>
    );
}

/*
 * Turning on Approve on another device (docs/two-step-design.md 12): the password (and the
 * step, once it is on), then one real approval from another device, asked from here the way a
 * sign-in asks. The account's first method turns the step on, and its backup codes follow.
 *
 * The person says which of their devices is to approve, and only that one is asked. With no
 * method yet, every signed-in device looks the same to the server, one someone else opened
 * with the password among them: a request any of them could answer would let that one answer
 * first, and count as the person's own from then on.
 *
 * The list alone proves nothing: a device's name and kind are its own words, and someone with
 * the password can sign in as "Maya’s iPhone". So none is ever chosen for the person, and the
 * approval is not enough: the device that approved draws a code and shows it, and the person
 * types it here. This browser has nothing to check it against (it is in nothing the server
 * sends here), so it is sent as typed and the server compares, once: a wrong one ends the
 * request, and the other device is asked again. A device the person is not holding shows them
 * nothing to type; and someone who only asked, from anywhere, cannot work the code out.
 *
 * Turning the step on offers to remove the other devices, ticked, as the authenticator app
 * does: every device but this one and the one that approved, which is the method.
 */
function DeviceDialog({
    user,
    first,
    approvers,
    onBack,
    onClose,
    onForget,
    onDone,
}: SetupProps & {
    /* The devices that could approve, for the person to choose one. */
    approvers: Approver[];
}) {
    const group = useId();
    const step = useStepUp('two-step');
    const [password, setPassword] = useState('');
    const [tried, setTried] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [started, setStarted] = useState<{ id: string; token: string } | null>(null);
    // The request the chosen device approved: its code, which that device shows, is typed here.
    const [ready, setReady] = useState<{ requestId: string } | null>(null);
    const [typed, setTyped] = useState('');
    const words = useCodes(started !== null);
    // Never chosen for the person, even when there is one: the names are the devices' own words.
    const [chosenId, setChosenId] = useState('');
    const chosen = approvers.find((device) => device.id === chosenId);
    const [signOutOthers, setSignOutOthers] = useState(true);
    const on = useTurnedOn({ user, onClose, onDone });
    // Another tab can turn the step on while this is open: it then asks for the step, and what
    // this adds is one more method.
    const turningOn = first && !step.challenge;
    const era = useForgottenOnLock(onForget);
    const { ask } = step;
    useEffect(() => {
        if (!first) void ask().catch(() => {});
        // Only when the dialog opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [first]);

    async function start() {
        setTried(true);
        if (!password || !chosen) return;
        setPending(true);
        setError('');
        try {
            if (await step.ask()) return;
            const twoStep = await step.prove();
            if (twoStep === null) return;
            const at = era.current;
            const next = await authClient.startDeviceMethod(password, twoStep);
            if (at !== era.current) return;
            setStarted(next);
            setTried(false);
        } catch (cause) {
            cue('error');
            if (!(await step.failed(cause))) setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    async function confirm() {
        if (!started || !ready) return;
        setPending(true);
        setError('');
        try {
            const at = era.current;
            const code = words?.normalizeApprovalCode(typed);
            if (!code) return;
            const confirmed = await authClient.confirmDeviceMethod(started, ready.requestId, code);
            if (at !== era.current) return;
            cue('success');
            if ('backupCodes' in confirmed) {
                on.show(confirmed.backupCodes);
                // Every other device but the one that approved: it is the method.
                if (turningOn && signOutOthers && chosen) on.signOutOthers(password, chosen.id);
                return;
            }
            // Turning the step on always comes back with the codes: without them this is not
            // the server's answer to that, and the section behind is read again.
            if (turningOn)
                throw new LostReply(
                    'The server’s answer didn’t arrive, so HushOS can’t tell whether two-step sign-in was turned on. Check before you try again.',
                );
            onDone('Approve on another device is on');
            onClose();
        } catch (cause) {
            cue('error');
            setReady(null);
            setTyped('');
            setError(authError(cause));
            // A code that was not the other device's: that request is over, one try, and the
            // setup stands. The other device is asked again from here, for a new code.
            if ((cause as { code?: unknown } | null)?.code === 'device-code') return;
            // Anything else: the approval is used up or over either way. The setup starts
            // again, and the section behind is read again in case it went through.
            setStarted(null);
            onDone('');
        } finally {
            setPending(false);
        }
    }
    if (on.screen) return on.screen;
    if (started && chosen)
        return (
            <Shell
                step="ask"
                at={1}
                pending={pending}
                title={`Approve on ${approverName(chosen)}`}
                onSubmit={() => void confirm()}
                footer={
                    <>
                        <Leave
                            onBack={
                                first
                                    ? () => {
                                          setStarted(null);
                                          setReady(null);
                                          setTyped('');
                                          setError('');
                                          setTried(false);
                                      }
                                    : undefined
                            }
                            onClose={onClose}
                            pending={pending}
                        />
                        {ready && (
                            <Button
                                type="submit"
                                disabled={pending || words?.normalizeApprovalCode(typed) == null}
                            >
                                {pending ? 'Checking' : turningOn ? 'Turn on' : 'Add'}
                            </Button>
                        )}
                    </>
                }
            >
                {/* The press of Continue asked for it: the request goes out as this opens. */}
                <DeviceAsk
                    key={started.token}
                    token={started.token}
                    purpose="device-approval"
                    approved={ready?.requestId ?? ''}
                    auto
                    disabled={pending}
                    approver={{ id: chosen.id, name: approverName(chosen) }}
                    onApproved={(requestId) => {
                        setError('');
                        setReady({ requestId });
                    }}
                />
                {/* That device approved: it now shows the code, and it is typed here. */}
                {ready && (
                    <WordCodeField
                        label={`Code on ${approverName(chosen)}`}
                        codes={words}
                        value={typed}
                        onChange={(next) => {
                            setTyped(next);
                            setError('');
                        }}
                        readOnly={pending}
                    />
                )}
                <Problem>{error}</Problem>
            </Shell>
        );
    return (
        <Shell
            step="password"
            at={0}
            pending={pending}
            title={first ? 'Approve on another device' : 'Turn on Approve on another device?'}
            onSubmit={() => void start()}
            footer={
                <>
                    <Leave
                        onBack={first ? onBack : undefined}
                        onClose={onClose}
                        pending={pending}
                    />
                    <Button type="submit" disabled={pending}>
                        {pending ? 'Checking' : 'Continue'}
                    </Button>
                </>
            }
        >
            <div className="flex min-w-0 flex-col gap-2" data-approvers>
                <span id={`${group}-label`} className="text-[13px] font-semibold">
                    Device that will approve
                </span>
                <RadioGroup
                    aria-labelledby={`${group}-label`}
                    aria-describedby={tried && !chosen ? `${group}-missing` : undefined}
                    value={chosenId}
                    disabled={pending}
                    onValueChange={(value) => setChosenId(value as string)}
                    className="flex-col items-stretch gap-1"
                >
                    {approvers.map((device) => (
                        <div key={device.id} className="flex min-h-11 items-center gap-3 text-sm">
                            <RadioGroupItem
                                value={device.id}
                                aria-labelledby={`${group}-${device.id}`}
                                aria-describedby={`${group}-${device.id}-about`}
                            />
                            {/* The row's words choose it too, for a finger; the circle is what is read out. */}
                            {/* oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- a larger target for the radio beside it */}
                            <span
                                className="flex min-w-0 flex-1 cursor-pointer flex-col"
                                onClick={() => !pending && setChosenId(device.id)}
                            >
                                <span
                                    id={`${group}-${device.id}`}
                                    className="font-semibold wrap-break-word"
                                >
                                    {approverName(device)}
                                </span>
                                <span
                                    id={`${group}-${device.id}-about`}
                                    className="text-[13px] text-muted-foreground"
                                >
                                    {deviceWords[device.kind ?? 'web']} · Added{' '}
                                    {roundedDay(device.createdAt)}
                                </span>
                            </span>
                        </div>
                    ))}
                </RadioGroup>
                {tried && !chosen && (
                    <p
                        id={`${group}-missing`}
                        role="alert"
                        className="text-[13px] text-destructive"
                    >
                        Choose the device that will approve.
                    </p>
                )}
            </div>
            <PasswordField
                value={password}
                onChange={setPassword}
                disabled={pending}
                tried={tried}
            />
            <StepUpFields step={step} disabled={pending} />
            {turningOn && (
                <SignOutOthers
                    checked={signOutOthers}
                    onChange={setSignOutOthers}
                    disabled={pending}
                    keeps={chosenId}
                />
            )}
            <Problem>{error}</Problem>
        </Shell>
    );
}

/* A key's name: a label for this list, by the device-name rules, and not encrypted. */
function RenameKeyDialog({
    method,
    onClose,
    onDone,
}: {
    method: TwoStepMethod;
    onClose: () => void;
    onDone: (said: string) => void;
}) {
    const [draft, setDraft] = useState(method.name ?? '');
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    async function save() {
        const name = draft.trim();
        if (!name) return setError('Enter a name.');
        if (Array.from(name).length > 40) return setError('Use no more than 40 characters.');
        setSaving(true);
        setError('');
        try {
            await authClient.renameTwoStepMethod(method.id, name);
            cue('success');
            onDone('');
            onClose();
        } catch (cause) {
            cue('error');
            setError(authError(cause));
        } finally {
            setSaving(false);
        }
    }
    return (
        <Shell
            step="rename"
            at={0}
            pending={saving}
            title="Rename passkey or security key"
            onSubmit={() => void save()}
            footer={
                <>
                    <Leave onClose={onClose} pending={saving} />
                    <Button type="submit" disabled={saving}>
                        {saving ? 'Saving' : 'Save name'}
                    </Button>
                </>
            }
        >
            <DialogField
                label="Name"
                value={draft}
                maxLength={40}
                autoComplete="off"
                disabled={saving}
                error={error}
                onChange={(event) => setDraft(event.target.value)}
            />
        </Shell>
    );
}

/*
 * Removing a method: the password and the step, by any method, the one being removed
 * included. Removing the last one is turning the step off, and is said so.
 */
function RemoveDialog({
    method,
    last: opened,
    onClose,
    onDone,
}: {
    method: TwoStepMethod;
    /* The account's only method when this opened: removing it turns the step off. */
    last: boolean;
    onClose: () => void;
    onDone: (said: string) => void;
}) {
    const step = useStepUp('two-step');
    // What the person is told, and what the request says they were told: the server refuses to
    // turn the step off for someone told that it stays on. Only that refusal changes it, so the
    // words never change under a press.
    const [last, setLast] = useState(opened);
    const { id } = useContext(FrameContext);
    useEffect(() => {
        // Read out from its new title, which is not where the press was.
        if (last && !opened) document.getElementById(`${id}-title`)?.focus();
    }, [last, opened, id]);
    const [password, setPassword] = useState('');
    const [tried, setTried] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const { ask } = step;
    useEffect(() => {
        void ask().catch(() => {});
        // Only when the dialog opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    const app = method.kind === 'totp';
    const another = method.kind === 'device';
    async function submit() {
        setTried(true);
        if (!password) return;
        setPending(true);
        setError('');
        try {
            if (await step.ask()) return;
            const twoStep = await step.prove();
            if (twoStep === null) return;
            const removed = await authClient.removeTwoStepMethod(
                method.id,
                password,
                twoStep,
                !last,
            );
            cue('success');
            onDone(
                !removed.on
                    ? 'Two-step sign-in is off'
                    : app
                      ? 'Authenticator app removed'
                      : another
                        ? 'Approve on another device is off'
                        : 'Passkey or security key removed',
            );
            onClose();
        } catch (cause) {
            cue('error');
            // Any failure may hide a removal that went through (a lost reply, a dropped
            // connection, a gateway's 502): the section behind this dialog is read again.
            onDone('');
            // The other methods went in another tab: this now says what it does, and waits for
            // another press.
            if ((cause as { code?: unknown } | null)?.code === 'last-method') setLast(true);
            if (!(await step.failed(cause))) setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    return (
        <Shell
            step="remove"
            at={0}
            pending={pending}
            title={
                last
                    ? 'Turn off two-step sign-in?'
                    : app
                      ? 'Remove your authenticator app?'
                      : another
                        ? 'Turn off Approve on another device?'
                        : 'Remove this passkey or security key?'
            }
            description={
                last
                    ? 'Your password alone will sign you in, and your backup codes will stop working.'
                    : app
                      ? 'Its codes will stop working for sign-in.'
                      : another
                        ? 'Your other devices will no longer approve your sign-ins.'
                        : `${method.name ?? 'This key'} will stop working for sign-in.`
            }
            onSubmit={() => void submit()}
            footer={
                <>
                    <Leave onClose={onClose} pending={pending} />
                    <Button type="submit" variant="destructive" disabled={pending}>
                        {last || another
                            ? pending
                                ? 'Turning off'
                                : 'Turn off'
                            : pending
                              ? 'Removing'
                              : 'Remove'}
                    </Button>
                </>
            }
        >
            <PasswordField
                value={password}
                onChange={setPassword}
                disabled={pending}
                tried={tried}
            />
            <StepUpFields step={step} disabled={pending} />
            <Problem>{error}</Problem>
        </Shell>
    );
}

/* A new set of ten, which replaces the old one: the password and the step, then the codes once. */
function NewCodesDialog({
    user,
    onClose,
    onForget,
    onDone,
}: Pick<SetupProps, 'user' | 'onClose' | 'onForget' | 'onDone'>) {
    const step = useStepUp('two-step');
    const [password, setPassword] = useState('');
    const [tried, setTried] = useState(false);
    const [pending, setPending] = useState(false);
    const [error, setError] = useState('');
    const [codes, setCodes] = useState<string[] | null>(null);
    const [kept, setKept] = useState(false);
    const era = useForgottenOnLock(onForget);
    const { ask } = step;
    useEffect(() => {
        void ask().catch(() => {});
        // Only when the dialog opens.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    async function submit() {
        setTried(true);
        if (!password) return;
        setPending(true);
        setError('');
        try {
            if (await step.ask()) return;
            const twoStep = await step.prove();
            if (twoStep === null) return;
            if (!twoStep) throw new Error('Turn on two-step sign-in first.');
            const at = era.current;
            const made = await authClient.newBackupCodes(password, twoStep);
            if (at !== era.current) return;
            setCodes(made.codes);
            cue('success');
            onDone('');
        } catch (cause) {
            cue('error');
            // As above, for any failure: new codes may have been made, so how many are left is read again.
            onDone('');
            if (!(await step.failed(cause))) setError(authError(cause));
        } finally {
            setPending(false);
        }
    }
    if (codes)
        return (
            <Shell
                {...codesStep(1, kept)}
                title="Save your new backup codes"
                description="Each works once, and they aren’t shown again."
                onSubmit={() => {
                    onDone('');
                    onClose();
                }}
            >
                <BackupCodes
                    codes={codes}
                    email={user.email}
                    kept={kept}
                    onKept={() => setKept(true)}
                />
            </Shell>
        );
    return (
        <Shell
            step="password"
            at={0}
            pending={pending}
            title="Make new backup codes?"
            description="The codes you have now stop working."
            onSubmit={() => void submit()}
            footer={
                <>
                    <Leave onClose={onClose} pending={pending} />
                    <Button type="submit" disabled={pending}>
                        {pending ? 'Making' : 'Make new codes'}
                    </Button>
                </>
            }
        >
            <PasswordField
                value={password}
                onChange={setPassword}
                disabled={pending}
                tried={tried}
            />
            <StepUpFields step={step} disabled={pending} />
            <Problem>{error}</Problem>
        </Shell>
    );
}
