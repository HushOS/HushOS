import { Link, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { AuthActions, AuthLayout, AuthNote, authLink } from '@/components/auth/auth-layout';
import { CodeField, type CodeFieldHandle } from '@/components/auth/code-field';
import { CheckEmailStep, useSent } from '@/components/auth/email-step';
import { Button } from '@/components/ui/button';
import { authClient } from '@/lib/auth/auth-client';
import { createCodeFlow } from '@/lib/auth/code-flow';
import { dropSent, readSent, replaceSent, sentIn } from '@/lib/auth/link-sent';
import { cue } from '@/lib/platform/sounds';

declare module '@tanstack/react-router' {
    interface HistoryState {
        /* The enrollment this tab verified, by code or by link (verified-email-step.tsx). */
        enrollmentId?: string;
    }
}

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
            // Another address starts afresh; another code for this one goes on here.
            key={sent.email}
            email={sent.email}
            onLinkOnly={setInstead}
        />
    );
}

function EnterCode({ email, onLinkOnly }: { email: string; onLinkOnly: (why: string) => void }) {
    const router = useRouter();
    const field = useRef<CodeFieldHandle>(null);
    // The code was right: said while the next page loads.
    const [right, setRight] = useState(false);
    const [flow] = useState(() =>
        createCodeFlow({
            sent: () => {
                const sent = sentIn(readSent(), 'register');
                return sent?.handle ? { ...sent, handle: sent.handle } : null;
            },
            verifySignupCode: authClient.verifySignupCode,
            sendAgain: (sent) => authClient.requestEmail(sent.email, 'register', sent.intent),
            onVerified: async (enrollmentId) => {
                setRight(true);
                try {
                    await router.navigate({
                        to: '/register/complete',
                        replace: true,
                        state: { enrollmentId },
                    });
                } catch (cause) {
                    setRight(false);
                    throw cause;
                }
                // The code did its job: neither the address nor the handle is kept any longer.
                dropSent();
            },
            onLinkOnly: (sent, why) => {
                onLinkOnly(why);
                replaceSent(sent, { ...sent, handle: undefined });
            },
            cue,
        }),
    );
    // Left at the press, not when the next page has loaded: an answer in between is too late.
    useEffect(() => {
        const stop = router.subscribe('onBeforeNavigate', (event) => {
            if (event.hrefChanged) flow.leave();
        });
        return () => {
            stop();
            flow.leave();
        };
    }, [router, flow]);
    const { code, wrong, failed, doing, resent } = useStore(flow.state);
    // Refused, or sent anew: the next thing is to type.
    useEffect(() => {
        if (wrong || resent) field.current?.focus();
    }, [wrong, resent]);
    return (
        <AuthLayout
            step={2}
            title="Enter the code"
            art="MAIL"
            description={
                <>
                    We sent it to{' '}
                    <span className="font-semibold wrap-anywhere text-foreground">{email}</span>.
                    The link in that email works too.
                </>
            }
        >
            {resent && <AuthNote tone="success">New code sent to {email}.</AuthNote>}
            {failed && <AuthNote tone="danger">{failed}</AuthNote>}
            <form
                method="post"
                className="flex flex-col gap-4"
                noValidate
                aria-busy={doing === 'checking'}
                onSubmit={(event) => {
                    event.preventDefault();
                    void flow.check();
                }}
            >
                <CodeField
                    ref={field}
                    id="signup-code"
                    label="Code from the email"
                    value={code}
                    busy={doing === 'checking'}
                    done={right}
                    error={wrong}
                    onChange={flow.type}
                    onComplete={() => void flow.check()}
                />
                {failed && code.length === 6 && (
                    <AuthActions
                        action={
                            <Button type="submit" size="lg" disabled={doing !== null}>
                                Try again
                            </Button>
                        }
                    />
                )}
            </form>
            <p aria-live="polite" className="sr-only">
                {doing === 'checking' ? 'Checking the code' : ''}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
                <button
                    type="button"
                    disabled={doing !== null}
                    onClick={() => void flow.sendAgain()}
                    className="cursor-pointer font-semibold underline underline-offset-4 hover:text-primary disabled:opacity-60"
                >
                    {doing === 'sending' ? 'Sending…' : 'Send a new code'}
                </button>
                <Link to="/register" className={authLink}>
                    Use another email
                </Link>
            </div>
            <p className="text-[13px] text-muted-foreground">Not there? Check your spam folder.</p>
        </AuthLayout>
    );
}
