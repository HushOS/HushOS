import type { StepMethod } from '@hushos/auth/api';
import { cn } from 'cn';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { AuthHead } from '@/components/auth/auth-layout';
import { CodeField } from '@/components/auth/code-field';
import { DeviceAsk } from '@/components/auth/device-ask';
import { SECRET_FIELD } from '@/components/auth/password-input';
import { Steps } from '@/components/auth/steps';
import { Way, WayList } from '@/components/auth/way-list';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { preloadPasskeys } from '@/lib/auth/passkeys';
import { phraseWords, stepNote, type StepDraft, type StepUp } from '@/lib/auth/two-step';

/*
 * What a person answers a second step with (docs/two-step-design.md 4, 12): their passkey or
 * security key, a code from their authenticator app, another of their devices, a backup code,
 * or their recovery phrase.
 * One way at a time, opening on the account's usual one, with the rest behind Use another
 * way. The same fields serve the sign-in page, the unlock form and the dialogs that change
 * the account. Signing in, each way is a screen of its own whose title is the instruction, and
 * the list of ways is one too. In a dialog they sit beneath the dialog's own fields.
 * A passkey has no field: the form's own button asks for it.
 */

const labels: Record<StepMethod, string> = {
    webauthn: 'Passkey or security key',
    totp: 'Code from your authenticator app',
    device: 'Another device',
    backup: 'Backup code',
    phrase: 'Recovery phrase',
};
/* What you need for each, said in the list. */
const needs: Record<StepMethod, string> = {
    webauthn: 'Your fingerprint, face or a security key',
    totp: 'A six-digit code',
    device: 'Approve it where you’re signed in',
    backup: 'One you saved',
    phrase: 'Your 24 words',
};
const titles: Record<StepMethod, { title: string; description?: string }> = {
    webauthn: {
        title: 'Use your passkey',
        description: 'Your browser asks for your fingerprint, face or security key.',
    },
    totp: { title: 'Enter your app’s code', description: 'It changes every 30 seconds.' },
    // The request's own panel says what to do.
    device: { title: 'Approve on another device' },
    backup: { title: 'Enter a backup code', description: 'Each one works once.' },
    phrase: { title: 'Enter your recovery phrase' },
};

/* The quiet text actions under the step: Use another way, and the sign-in's Start again. */
export const stepAction =
    'h-9 cursor-pointer rounded-sm font-medium text-foreground underline underline-offset-4 outline-none hover:text-primary focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default disabled:opacity-60 pointer-coarse:h-11';

/* An instruction as a title: the page's own on the sign-in card, or a section's under one. */
function Head({
    page,
    title,
    description,
}: {
    page: boolean;
    title: string;
    description?: string;
}) {
    if (page) return <AuthHead title={title} description={description} />;
    return (
        <div className="flex flex-col gap-1">
            <h2
                data-step-title
                tabIndex={-1}
                className="text-lg font-bold tracking-[-0.01em] outline-none"
            >
                {title}
            </h2>
            {description && <p className="text-sm text-muted-foreground">{description}</p>}
        </div>
    );
}

export function StepFields({
    methods,
    draft,
    onChange,
    error,
    disabled,
    refocus = 0,
    reload = false,
    note = '',
    ask,
    screen,
}: {
    /* What can answer this step, in the order to offer it. */
    methods: readonly StepMethod[];
    draft: StepDraft;
    onChange: (draft: StepDraft) => void;
    /* What was wrong with the last answer, or with what is typed. */
    error?: string;
    disabled?: boolean;
    /* Raised after an answer was refused: the field takes the cursor back, its text selected. */
    refocus?: number;
    /*
     * The step offered nothing this page can answer from the start, which a newer page might:
     * only then is reloading worth suggesting. When the ways ran out after refusals, it is not.
     */
    reload?: boolean;
    /* One line above the fields: the usual way is not on offer, or a newer HushOS has more. */
    note?: string;
    /* The step itself, for asking another device: its token, and what it is for. */
    ask?: { token: string; purpose: string };
    /*
     * The step is the whole form (signing in, unlocking), so each way is a screen of its own, and
     * the usual way starts as it opens: another device is asked without a press.
     */
    screen?: {
        /* The way's title is the page's, not a section's. */
        page: boolean;
        /* Said under the title: a refusal that was not the field's own. */
        notice?: ReactNode;
        /* The code was right. */
        done: boolean;
        /* The sixth digit sends the app's code. */
        onCode: (draft: StepDraft) => void;
        /* The form's own button, under the field. */
        actions?: ReactNode;
        /* Beside Use another way, at the end of its row: Start again. */
        aside: ReactNode;
    };
}) {
    const id = useId();
    // The other ways stay behind one button until asked for; choosing one puts them away again.
    const [choosing, setChoosing] = useState(false);
    // How many screens in: Back is one fewer, so the screen before comes back the way it left.
    const [at, setAt] = useState(0);
    // Opened from the keyboard, the cursor goes into the list: it comes before Back in the page.
    const choices = useRef<HTMLUListElement>(null);
    const [opened, setOpened] = useState(0);
    useEffect(() => {
        if (opened) choices.current?.querySelector('button')?.focus();
    }, [opened]);
    // Another device is asked on a press, or as the sign-in step opens on it (`start`). Choosing
    // it among the other ways is that press; a dialog that merely opened on it shows a button first.
    const [pressed, setPressed] = useState(screen !== undefined);
    // The library a key is asked through is fetched once a key is on offer, ahead of the press.
    const keyed = methods.includes('webauthn');
    useEffect(() => {
        if (keyed) preloadPasskeys();
    }, [keyed]);
    // The draft follows the methods on offer (`draftFor`); this only guards a render between.
    const method = methods.includes(draft.method) ? draft.method : methods[0];
    // A refusal, or a way taken away, puts the list back too: the field it shows is the news.
    // Noticed while rendering (React's "adjusting state when a prop changes"), not in an effect.
    const [seen, setSeen] = useState({ refocus, method });
    if (seen.refocus !== refocus || seen.method !== method) {
        setSeen({ refocus, method });
        setChoosing(false);
        if (choosing) setAt(at + 1);
    }
    // With one way left there is nothing to choose: never a list with no way back out of it.
    const open = choosing && methods.length > 1;
    // After the person switched to another way, or the one they used was withdrawn, or an
    // answer was refused: the cursor goes to the field now shown, so the next thing typed
    // lands there and a screen reader is not left on a control that is gone.
    const shown = useRef(method);
    const asked = useRef(refocus);
    useEffect(() => {
        if (shown.current === method && asked.current === refocus) return;
        const refused = asked.current !== refocus;
        shown.current = method;
        asked.current = refocus;
        // Found by its id: the screen on its way out still holds the field it had.
        const field = document.getElementById(`${id}-${method}`);
        if (!field) return;
        field.focus();
        if (refused) (field as HTMLInputElement).select();
    }, [id, method, refocus]);
    const links = (switching: boolean) =>
        (switching || screen) && (
            <div className="flex min-h-9 items-center justify-between gap-3 text-sm">
                {switching && (
                    <button
                        type="button"
                        disabled={disabled}
                        aria-expanded={screen ? undefined : open}
                        onClick={() => {
                            if (!open) setOpened((count) => count + 1);
                            setAt(open ? at - 1 : at + 1);
                            setChoosing(!open);
                        }}
                        className={stepAction}
                    >
                        {open ? 'Back' : 'Use another way'}
                    </button>
                )}
                {screen && <div className="ml-auto">{screen.aside}</div>}
            </div>
        );
    if (!method) {
        const stuck = (
            <p role="alert" className="text-sm text-destructive">
                {reload
                    ? 'This page can’t answer this account’s second step. Reload it to get the latest HushOS, then sign in again.'
                    : 'There is no other way to answer this step from here right now. Start again in a while.'}
            </p>
        );
        if (!screen) return stuck;
        return (
            <Steps step="none" at={at + 1}>
                <div className="flex flex-col gap-4">
                    <Head page={screen.page} title="One more step" />
                    {screen.notice}
                    {stuck}
                    {links(false)}
                </div>
            </Steps>
        );
    }
    const fieldId = `${id}-${method}`;
    const describedBy = `${fieldId}-note`;
    // Under a title that says it, a field's label is a screen reader's; a passkey and another
    // device have no field, and need a word of their own only in a dialog.
    const typed = method === 'backup' || method === 'phrase';
    const quiet = screen ? 'sr-only' : 'text-[13px] font-semibold';
    const count = phraseWords(draft.phrase).length;
    const asking = method === 'device' && ask && (
        <DeviceAsk
            key={ask.token}
            token={ask.token}
            purpose={ask.purpose}
            approved={draft.device}
            auto={pressed}
            disabled={disabled}
            onApproved={(requestId) => onChange({ ...draft, method: 'device', device: requestId })}
        />
    );
    const answer = (
        <div className="flex flex-col gap-1.5">
            {(typed || (method === 'webauthn' && !screen)) && (
                <div className="flex items-baseline justify-between gap-3">
                    {typed ? (
                        <label htmlFor={fieldId} className={quiet}>
                            {labels[method]}
                        </label>
                    ) : (
                        <span className={quiet}>{labels[method]}</span>
                    )}
                    {method === 'phrase' && (
                        <span
                            className={cn(
                                'ml-auto text-[13px] tabular-nums',
                                count === 24 ? 'text-success' : 'text-muted-foreground',
                            )}
                        >
                            {count} of 24 words
                        </span>
                    )}
                </div>
            )}
            {method === 'totp' && (
                <CodeField
                    id={fieldId}
                    label={labels.totp}
                    labelled={!screen}
                    // oxlint-disable-next-line jsx-a11y/no-autofocus -- the one field the step asks for
                    autoFocus={screen !== undefined}
                    value={draft.totp}
                    // Read-only while it is checked, not disabled: the cursor stays in it.
                    busy={disabled}
                    done={screen?.done}
                    error={error}
                    onChange={(totp) => onChange({ ...draft, method, totp })}
                    // Only where nothing but signing in hangs on it: a change to the account is
                    // made by its own button.
                    onComplete={screen && ((totp) => screen.onCode({ ...draft, method, totp }))}
                />
            )}
            {asking}
            {method === 'backup' && (
                <Input
                    id={fieldId}
                    // oxlint-disable-next-line jsx-a11y/no-autofocus -- the one field the step asks for
                    autoFocus={screen !== undefined}
                    autoComplete="off"
                    maxLength={16}
                    placeholder="XXXXX-XXXXX"
                    value={draft.backup}
                    readOnly={disabled}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? describedBy : undefined}
                    onChange={(event) =>
                        onChange({ ...draft, method, backup: event.target.value.toUpperCase() })
                    }
                    className="h-12 font-mono text-lg tracking-[0.08em] sm:text-lg"
                    {...SECRET_FIELD}
                />
            )}
            {method === 'phrase' && (
                <Textarea
                    id={fieldId}
                    // oxlint-disable-next-line jsx-a11y/no-autofocus -- the one field the step asks for
                    autoFocus={screen !== undefined}
                    autoComplete="off"
                    value={draft.phrase}
                    readOnly={disabled}
                    aria-invalid={Boolean(error)}
                    aria-describedby={error ? describedBy : undefined}
                    onChange={(event) => onChange({ ...draft, method, phrase: event.target.value })}
                    // Monospaced at the same size at every width.
                    className="min-h-24 font-mono text-[15px] sm:text-[15px]"
                    {...SECRET_FIELD}
                />
            )}
            {/* The code's own field says what was wrong with it. */}
            {method !== 'totp' &&
                (error ? (
                    <p id={describedBy} role="alert" className="text-[13px] text-destructive">
                        {error}
                    </p>
                ) : (
                    method === 'webauthn' &&
                    !screen && (
                        <p className="text-[13px] text-muted-foreground">
                            Your browser asks for it when you continue.
                        </p>
                    )
                ))}
        </div>
    );
    const list = (
        <WayList ref={choices} label="Other ways">
            {methods
                .filter((other) => other !== method)
                .map((other) => (
                    <Way
                        key={other}
                        method={other}
                        need={needs[other]}
                        disabled={disabled}
                        onChoose={() => {
                            setChoosing(false);
                            setAt(at + 1);
                            setPressed(other === 'device');
                            onChange({ ...draft, method: other });
                        }}
                    />
                ))}
        </WayList>
    );
    const line = note && (
        <p data-step-note className="text-[13px] text-muted-foreground">
            {note}
        </p>
    );
    if (screen)
        return (
            <div data-step-method={method}>
                <Steps step={open ? 'ways' : method} at={at}>
                    {open ? (
                        <div className="flex flex-col gap-4">
                            <Head page={screen.page} title="Use another way" />
                            {screen.notice}
                            {list}
                            {/* The request made to another device goes on, and is heard, meanwhile. */}
                            {asking && <div hidden>{asking}</div>}
                            {links(true)}
                        </div>
                    ) : (
                        <div className="flex flex-col gap-4">
                            <Head page={screen.page} {...titles[method]} />
                            {screen.notice}
                            {line}
                            {answer}
                            {screen.actions}
                            {links(methods.length > 1)}
                        </div>
                    )}
                </Steps>
            </div>
        );
    // In a dialog the dialog's own button stays pressable, so the field stays in sight.
    return (
        <div className="flex flex-col gap-2.5" data-step-method={method}>
            {line}
            {answer}
            {open && list}
            {links(methods.length > 1)}
        </div>
    );
}

/*
 * The step inside a dialog that changes the account: shown once the account turns out to need
 * it, beneath the dialog's own fields, and answered with the same press that makes the change.
 */
export function StepUpFields({ step, disabled }: { step: StepUp; disabled?: boolean }) {
    if (!step.challenge) return null;
    return (
        <div className="flex flex-col gap-2.5" data-step-up>
            <p className="text-[13px] text-muted-foreground">
                Two-step sign-in is on, so this needs your second step too.
            </p>
            <StepFields
                methods={step.methods}
                draft={step.draft}
                onChange={step.setDraft}
                error={step.invalid || step.error}
                disabled={disabled}
                refocus={step.refocus}
                note={stepNote(step.challenge, 'change')}
                ask={{ token: step.challenge.token, purpose: step.purpose }}
            />
        </div>
    );
}
