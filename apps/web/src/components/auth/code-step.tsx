import { Link, useRouter } from '@tanstack/react-router';
import { useRef, useState } from 'react';
import { AuthActions, AuthLayout, AuthNote, authLink } from '@/components/auth/auth-layout';
import { CodeField, type CodeFieldHandle, digitsOf } from '@/components/auth/code-field';
import { CheckEmailStep, useSent } from '@/components/auth/email-step';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth/auth-client';
import { dropSent, rememberSent } from '@/lib/auth/link-sent';
import { authError } from '@/lib/platform/form';
import { cue } from '@/lib/platform/sounds';

/*
 * The second step of a web sign-up: the six digits from the email, typed in the tab that asked
 * (docs/opaque-auth-design.md, "The sign-up code"). Without a handle for this tab's code (the
 * page opened anew, codes paused, a server that has none) it is the inbox page, for the link.
 */
export function SignupCodeStep() {
    const sent = useSent('register');
    // Why the code was given up on: said over the inbox page that takes its place.
    const [instead, setInstead] = useState('');
    if (!sent?.handle) return <CheckEmailStep purpose="register" note={instead} />;
    return (
        <EnterCode
            // A new code starts the field and its words afresh; an unchanged one keeps them.
            key={sent.email}
            sent={{ ...sent, handle: sent.handle }}
            onLinkOnly={(message) => {
                setInstead(message);
                rememberSent({ ...sent, handle: undefined });
            }}
        />
    );
}

/* What a refusal asks of the page, by its code; anything else is a request that did not get through. */
const refusal = (cause: unknown) => {
    const { code, status } = cause as { code?: unknown; status?: unknown };
    if (code === 'code-wrong' || code === 'code-over') return code;
    // `code-limited` and `code-unavailable`, and a server from before codes, which has no such route.
    if (code === 'code-limited' || code === 'code-unavailable' || status === 404)
        return 'link-only';
    return null;
};

function EnterCode({
    sent,
    onLinkOnly,
}: {
    sent: NonNullable<ReturnType<typeof useSent>> & { handle: string };
    onLinkOnly: (message: string) => void;
}) {
    const router = useRouter();
    const field = useRef<CodeFieldHandle>(null);
    const [code, setCode] = useState('');
    const [wrong, setWrong] = useState('');
    /* The request failed on the way: the digits stay, and Try again sends them. */
    const [failed, setFailed] = useState('');
    const [checking, setChecking] = useState(false);
    const [sending, setSending] = useState(false);
    const [resent, setResent] = useState(false);
    // One check at a time, whatever a fast double press or an autofill sends.
    const busy = useRef(false);

    async function goOn() {
        cue('ready');
        await router.navigate({ to: '/register/complete', replace: true });
        // The code did its job: neither the address nor the handle is kept any longer.
        dropSent();
    }
    async function check(digits: string) {
        if (busy.current) return;
        if (digits.length < 6) {
            setWrong('Enter the six digits from the email.');
            return;
        }
        busy.current = true;
        setChecking(true);
        setWrong('');
        setFailed('');
        try {
            await authClient.verifySignupCode({
                email: sent.email,
                handle: sent.handle,
                code: digits,
            });
            await goOn();
        } catch (cause) {
            const kind = refusal(cause);
            // Used already, perhaps by this tab's twin (duplicated, or back from the browser's
            // cache): this browser then holds that address verified, and goes on with it.
            if (kind === 'code-over') {
                const verified = await authClient.enrollment('register').catch(() => null);
                if (verified?.enrollment?.email === sent.email.toLowerCase()) {
                    await goOn();
                    return;
                }
            }
            cue('error');
            if (kind === 'link-only')
                onLinkOnly(
                    (cause as { code?: unknown }).code
                        ? authError(cause)
                        : 'Codes don’t work right now. Open the link in the email instead.',
                );
            else if (kind) {
                setCode('');
                setWrong(authError(cause));
                field.current?.focus();
            } else setFailed(authError(cause));
        } finally {
            busy.current = false;
            setChecking(false);
        }
    }
    async function resend() {
        setSending(true);
        setWrong('');
        setFailed('');
        setResent(false);
        try {
            const { handle } = await authClient.requestEmail(sent.email, 'register', sent.intent);
            cue('success');
            setCode('');
            setResent(true);
            rememberSent({ ...sent, handle });
            field.current?.focus();
        } catch (cause) {
            cue('error');
            setFailed(authError(cause));
        } finally {
            setSending(false);
        }
    }
    return (
        <AuthLayout
            step={2}
            title="Enter the code"
            art="MAIL"
            description={
                <>
                    We sent it to{' '}
                    <span className="font-semibold wrap-anywhere text-foreground">
                        {sent.email}
                    </span>
                    . The link in that email works too.
                </>
            }
        >
            {resent && <AuthNote tone="success">New code sent to {sent.email}.</AuthNote>}
            {failed && <AuthNote tone="danger">{failed}</AuthNote>}
            <form
                className="flex flex-col gap-4"
                noValidate
                aria-busy={checking}
                onSubmit={(event) => {
                    event.preventDefault();
                    void check(code);
                }}
            >
                <CodeField
                    ref={field}
                    id="signup-code"
                    label="Code from the email"
                    value={code}
                    busy={checking}
                    error={wrong}
                    onChange={(value) => {
                        setCode(digitsOf(value));
                        setWrong('');
                    }}
                    onComplete={(value) => void check(value)}
                />
                {failed && code.length === 6 && (
                    <AuthActions
                        action={
                            <Button type="submit" size="lg" disabled={checking}>
                                Try again
                            </Button>
                        }
                    />
                )}
            </form>
            <p aria-live="polite" className="sr-only">
                {checking ? 'Checking the code' : ''}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <button
                    type="button"
                    disabled={sending || checking}
                    onClick={() => void resend()}
                    className="cursor-pointer font-semibold underline underline-offset-4 hover:text-primary disabled:opacity-60"
                >
                    {sending ? 'Sending…' : 'Send a new code'}
                </button>
                <Link to="/register" className={authLink}>
                    Use another email
                </Link>
            </div>
            <p className="text-[13px] text-muted-foreground">
                Not there? Check your spam folder. The code and the link work once, for 30 minutes.
            </p>
        </AuthLayout>
    );
}
