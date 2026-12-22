import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useHydrated, useLocation } from '@tanstack/react-router';
import { AuthActions, AuthLayout } from '@/components/auth/auth-layout';
import { buttonVariants } from '@/components/ui/button';
import { Spinner } from '@/components/shared/motion';
import { authClient } from '@/lib/auth/auth-client';
import { authError } from '@/lib/platform/form';
import { forgetSent } from '@/lib/auth/link-sent';
import { cue } from '@/lib/platform/sounds';

type Enrollment = { id: string; email: string };

/*
 * Between the emailed link and the form it leads to, for sign-up and a password reset. One
 * browser has one verified email for all its tabs. Each tab's history keeps which one is its
 * own, from the code step or the link, and the server refuses to act for any other; when another
 * tab has verified an address since, this one says so instead of going on with that one.
 */
export function VerifiedEmailStep({
    initialEnrollment,
    purpose,
    children,
}: {
    initialEnrollment: Enrollment | null;
    purpose: 'register' | 'recover';
    /* `onChanged`: the server refused with `enrollment-changed`. */
    children: (enrollment: Enrollment, onChanged: () => void) => ReactNode;
}) {
    const hash = useLocation({ select: (location) => location.hash });
    const processed = useRef<string | undefined>(undefined);
    const [enrollment, setEnrollment] = useState(initialEnrollment);
    const [error, setError] = useState('');
    const [pending, setPending] = useState(false);
    const own = useLocation({ select: ({ state }) => state.enrollmentId });
    // The server renders without the tab's history: the page first shows what it was sent.
    const hydrated = useHydrated();
    const [changed, setChanged] = useState(false);
    useEffect(() => {
        if (processed.current === hash) return;
        processed.current = hash;
        const token = new URLSearchParams(window.location.hash.slice(1)).get('verify');
        if (window.location.hash)
            window.history.replaceState(window.history.state, '', window.location.pathname);
        if (!token) return;
        // The URL fragment is an external, one-time email-verification event.
        // eslint-disable-next-line react/set-state-in-effect
        setPending(true);
        void authClient
            .verifyEmail(token)
            .then(({ enrollment }) => {
                if (enrollment.purpose !== purpose)
                    throw new Error(
                        'This link belongs to a different account flow. Request a new link.',
                    );
                cue('ready');
                // The link did its job: the address it was sent to is not kept any longer.
                forgetSent({ email: enrollment.email, purpose });
                // Kept with this tab's page, as the code step does: after a reload the browser may
                // hold what another tab has verified since (above).
                window.history.replaceState(
                    { ...window.history.state, enrollmentId: enrollment.id },
                    '',
                );
                setEnrollment(enrollment);
            })
            .catch((error) => {
                cue('error');
                setError(authError(error));
            })
            .finally(() => setPending(false));
    }, [hash, purpose]);
    if (enrollment && !pending && !error) {
        if (changed || (hydrated && own && own !== enrollment.id))
            return <Elsewhere purpose={purpose} />;
        return children(enrollment, () => setChanged(true));
    }
    const otherFlow = error.includes('different account flow');
    // Used, late, or unknown to the server all read the same: it isn't valid any more.
    const expired = /expired|invalid|used|not valid|no longer/i.test(error);
    if (pending)
        return (
            <AuthLayout title="Checking your link…">
                <output className="flex items-center gap-2.5 text-sm text-muted-foreground">
                    <Spinner />
                    This only takes a moment.
                </output>
            </AuthLayout>
        );
    return (
        <AuthLayout
            title={
                !error
                    ? 'Open the link from your email'
                    : otherFlow
                      ? 'This link is for something else'
                      : expired
                        ? 'This link has expired'
                        : 'This link didn’t work'
            }
            description={
                !error
                    ? purpose === 'register'
                        ? 'This page needs the code or the link we emailed you.'
                        : 'This page needs the link we emailed you. It works once, for 30 minutes.'
                    : otherFlow
                      ? purpose === 'register'
                          ? 'It resets a password. Open the newest email, or send a new one.'
                          : 'It creates an account rather than resetting a password. Open the newest email, or ask for a new link here.'
                      : expired
                        ? purpose === 'register'
                            ? 'Links work once, for 30 minutes.'
                            : 'Links work once, for 30 minutes. Send yourself a new one and open the newest email.'
                        : error
            }
        >
            <AuthActions
                action={
                    <Link
                        to={purpose === 'register' ? '/register' : '/recover'}
                        className={buttonVariants({ size: 'lg' })}
                    >
                        {purpose === 'register' ? 'Send a new email' : 'Send a new link'}
                    </Link>
                }
            />
        </AuthLayout>
    );
}

function Elsewhere({ purpose }: { purpose: 'register' | 'recover' }) {
    const register = purpose === 'register';
    return (
        <AuthLayout
            title="Continued in another tab"
            description={`This ${register ? 'sign-up' : 'password reset'} was continued elsewhere. Start again to use this tab.`}
        >
            <AuthActions
                action={
                    <Link
                        to={register ? '/register' : '/recover'}
                        className={buttonVariants({ size: 'lg' })}
                    >
                        Start again
                    </Link>
                }
            />
        </AuthLayout>
    );
}
